import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createVerifier, demoProvider, fileStore, notchpayProvider, createPayment, money } from '../src/index.mjs';

const v = () => createVerifier({ provider: demoProvider() });

test('vrai paiement au bon montant : LIVRER', async () => {
  const r = await v().check({ reference: 'DEMO-OK-5000', expectedAmount: 5000 });
  assert.equal(r.verdict, 'LIVRER');
});

test('le même reçu montré deux fois : refusé la 2e fois', async () => {
  const ver = v();
  assert.equal((await ver.check({ reference: 'DEMO-OK-5000', expectedAmount: 5000 })).verdict, 'LIVRER');
  const r2 = await ver.check({ reference: 'demo-ok-5000 ', expectedAmount: 5000 });
  assert.equal(r2.verdict, 'NE_PAS_LIVRER');
});

test('deux caisses en même temps sur la même référence : une seule livre', async () => {
  const ver = v();
  const rs = await Promise.all([1, 2, 3].map(() => ver.check({ reference: 'DEMO-OK-5000', expectedAmount: 5000 })));
  assert.equal(rs.filter(r => r.verdict === 'LIVRER').length, 1);
});

test('capture inventée (référence inconnue) : NE_PAS_LIVRER', async () => {
  assert.equal((await v().check({ reference: 'MP260101.1234.A5678', expectedAmount: 5000 })).verdict, 'NE_PAS_LIVRER');
});

test('vrai reçu mais montant plus petit : NE_PAS_LIVRER', async () => {
  const r = await v().check({ reference: 'DEMO-OK-5000', expectedAmount: 15000 });
  assert.equal(r.verdict, 'NE_PAS_LIVRER');
  assert.match(r.raison, /insuffisant/);
});

test('mauvais montant ne « brûle » pas la référence', async () => {
  const ver = v();
  await ver.check({ reference: 'DEMO-OK-5000', expectedAmount: 15000 });
  assert.equal((await ver.check({ reference: 'DEMO-OK-5000', expectedAmount: 5000 })).verdict, 'LIVRER');
});

test('en attente : ATTENDRE ; échec : NE_PAS_LIVRER ; vieux reçu : NE_PAS_LIVRER', async () => {
  assert.equal((await v().check({ reference: 'DEMO-ATTENTE', expectedAmount: 5000 })).verdict, 'ATTENDRE');
  assert.equal((await v().check({ reference: 'DEMO-ECHEC', expectedAmount: 5000 })).verdict, 'NE_PAS_LIVRER');
  assert.equal((await v().check({ reference: 'DEMO-VIEUX', expectedAmount: 5000 })).verdict, 'NE_PAS_LIVRER');
});

test('panne du fournisseur : jamais LIVRER', async () => {
  const ver = createVerifier({ provider: { lookup: async () => { throw new Error('timeout'); } } });
  assert.equal((await ver.check({ reference: 'ABCD-1234', expectedAmount: 5000 })).verdict, 'ATTENDRE');
});

test('registre fichier : survit à un redémarrage', async () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kinyan-')), 'used.json');
  assert.equal((await createVerifier({ provider: demoProvider(), store: fileStore(f) }).check({ reference: 'DEMO-OK-5000', expectedAmount: 5000 })).verdict, 'LIVRER');
  assert.equal((await createVerifier({ provider: demoProvider(), store: fileStore(f) }).check({ reference: 'DEMO-OK-5000', expectedAmount: 5000 })).verdict, 'NE_PAS_LIVRER');
});

// --- Notch Pay, contre un faux serveur qui suit la doc officielle ---
function notchMock() {
  const db = new Map();
  return async (url, opt) => {
    const u = new URL(url);
    const ok = (status, json) => ({ status, json: async () => json });
    if (opt.headers.authorization !== 'test_cle') return ok(401, { message: 'Unauthorized' });
    if (opt.method === 'POST' && u.pathname === '/payments') {
      const b = JSON.parse(opt.body);
      const t = { reference: b.reference, amount: b.amount, currency: b.currency, status: 'pending', created_at: new Date().toISOString() };
      db.set(b.reference, t);
      return ok(201, { code: 201, transaction: t, authorization_url: `https://pay.notchpay.co/${b.reference}` });
    }
    const m = u.pathname.match(/^\/payments\/(.+)$/);
    if (opt.method === 'GET' && m) {
      const t = db.get(decodeURIComponent(m[1]));
      if (!t) return ok(404, { message: 'Payment not found' });
      return ok(202, { code: 202, transaction: { ...t, status: 'complete', completed_at: new Date().toISOString() } });
    }
    return ok(404, {});
  };
}

test('Notch Pay : créer, relire, puis vérifier avant de livrer', async () => {
  const np = notchpayProvider({ publicKey: 'test_cle', webhookSecret: 's3cret', fetchImpl: notchMock() });
  const p = createPayment({ amount: money('2500', 'XAF'), debitParty: [{ key: 'msisdn', value: '237670000000' }] });
  const out = await np.initiate(p);
  assert.equal(out.outcome, 'pending');
  assert.match(out.redirectUrl, /pay\.notchpay\.co/);
  const { effect } = await np.refresh(p);
  assert.equal(effect, 'FULFIL');
  assert.equal(p.status, 'PAID');
  const ver = createVerifier({ provider: np });
  assert.equal((await ver.check({ reference: p.id, expectedAmount: 2500 })).verdict, 'LIVRER');
  assert.equal((await ver.check({ reference: 'inconnue-999', expectedAmount: 2500 })).verdict, 'NE_PAS_LIVRER');
});

test('Notch Pay : signature du webhook (corps brut, hex) et refus sans secret', () => {
  const body = JSON.stringify({ event: 'payment.complete', data: { reference: 'x' } });
  const sig = crypto.createHmac('sha256', 's3cret').update(body).digest('hex');
  const np = notchpayProvider({ publicKey: 'test_cle', webhookSecret: 's3cret' });
  assert.equal(np.verifyNotification(body, sig), true);
  assert.equal(np.verifyNotification(body + ' ', sig), false);
  assert.equal(np.verifyNotification(body, 'zz'), false);
  assert.equal(notchpayProvider({ publicKey: 'test_cle' }).verifyNotification(body, sig), false);
});
