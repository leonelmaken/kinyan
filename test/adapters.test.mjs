import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { money, createPayment, gsmaProvider, campayProvider } from '../src/index.mjs';
import { startSimulator, signJwtHS256 } from '../crash-test/simulateur.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Mini fournisseur conforme GSMA : déduplication par X-CorrelationID, réponse perdue possible, /responses.
function gsmaMock({ dropFirst = false } = {}) {
  const byCorr = new Map(), tx = new Map(); let drop = dropFirst, debits = 0;
  const server = http.createServer(async (req, res) => {
    const send = (c, o) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    let body = ''; for await (const c of req) body += c;
    const corr = req.headers['x-correlationid'];
    if (req.method === 'POST' && req.url.startsWith('/transactions/type/')) {
      if (byCorr.has(corr)) return send(400, { errorCategory: 'businessRule', errorCode: 'DuplicateRequest' });
      const b = JSON.parse(body), ref = 'TX' + crypto.randomBytes(4).toString('hex');
      tx.set(ref, { transactionReference: ref, transactionStatus: 'completed', amount: b.amount, currency: b.currency }); debits++;
      byCorr.set(corr, ref);
      if (drop) { drop = false; return req.socket.destroy(); }
      return send(202, { serverCorrelationId: crypto.randomUUID(), status: 'pending', notificationMethod: 'polling', objectReference: ref });
    }
    if (req.method === 'GET' && req.url.startsWith('/responses/')) {
      const ref = byCorr.get(decodeURIComponent(req.url.split('/').pop()));
      return ref ? send(200, { link: `http://localhost:${server.address().port}/transactions/${ref}` }) : send(404, {});
    }
    if (req.method === 'GET' && req.url.startsWith('/transactions/')) {
      const t = tx.get(req.url.split('/').pop()); return t ? send(200, t) : send(404, {});
    }
    send(404, {});
  });
  return new Promise(r => server.listen(0, () => r({ server, url: `http://localhost:${server.address().port}`, debits: () => debits })));
}

test('GSMA : réponse perdue puis nouvel essai = 1 seul débit, paiement retrouvé', async () => {
  const mock = await gsmaMock({ dropFirst: true });
  const provider = gsmaProvider({ baseUrl: mock.url });
  const p = createPayment({ amount: money('5000', 'XAF'), debitParty: [{ key: 'msisdn', value: '237677777777' }], creditParty: [{ key: 'walletid', value: 'MARCHAND1' }] });
  assert.equal((await provider.initiate(p)).outcome, 'unknown');
  assert.equal(p.status, 'UNKNOWN');
  const again = await provider.initiate(p);                       // le client réappuie : même X-CorrelationID
  assert.equal(again.outcome, 'recovered'); assert.equal(again.effect, 'FULFIL');
  assert.equal(p.status, 'PAID'); assert.equal(mock.debits(), 1);
  mock.server.close();
});

test('GSMA : rien reçu par le fournisseur -> 404 sur /responses, relance sûre', async () => {
  const mock = await gsmaMock();
  const provider = gsmaProvider({ baseUrl: mock.url });
  const p = createPayment({ amount: money('1000', 'XAF') });
  const r = await provider.recover(p);
  assert.deepEqual(r, { outcome: 'not_found', safeToRetry: true });
  mock.server.close();
});

test('CamPay (simulateur) : jeton expiré, réponse perdue, notification vérifiée', async () => {
  const sim = await startSimulator({ port: 4110, dialect: 'campay', webhookKey: 'k' });
  const provider = campayProvider({ baseUrl: 'http://localhost:4110', username: 'app_user', password: 'app_pass', webhookKey: 'k' });
  await fetch('http://localhost:4110/_admin/plan', { method: 'POST', body: JSON.stringify({ phone: '237677777777', plan: { dropResponses: 1 } }) });
  const p = createPayment({ amount: money('100', 'XAF'), debitParty: [{ key: 'msisdn', value: '237677777777' }] });
  assert.equal((await provider.initiate(p)).outcome, 'unknown');
  await sleep(300);
  await fetch('http://localhost:4110/_admin/expire-tokens', { method: 'POST' });
  const r = await provider.recover(p);
  assert.equal(r.outcome, 'recovered'); assert.equal(p.status, 'PAID');
  const phone = await (await fetch('http://localhost:4110/_admin/phone/237677777777')).json();
  assert.equal(phone.debits, 1);
  assert.equal(provider.verifyNotification({ signature: signJwtHS256({ iat: 1 }, 'k') }), true);
  assert.equal(provider.verifyNotification({ signature: signJwtHS256({ iat: 1 }, 'faux') }), false);
  assert.equal(campayProvider({ baseUrl: 'x', username: 'u', password: 'p' }).verifyNotification({ signature: 'a.b.c' }), false);
  await sim.close();
});
