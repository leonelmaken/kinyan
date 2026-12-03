// v0.4 : lecture des statuts sans faux positif, plusieurs PSP pour un paiement, trésorerie, CamerPay.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { money, format, normalizeStatus, createPayment, applyProviderStatus, expire,
  createIntent, attempt, canFallback, refreshIntent, settle,
  reconcileFloat, routePayout, planRebalance, camerpayProvider, createVerifier } from '../src/index.mjs';

// ---------- statuts ----------
test('statuts : jamais « payé » sur un mot négatif ou inconnu', () => {
  for (const s of ['unsuccessful', 'incomplete', 'not_successful', 'unpaid', 'NOT PAID', 'failed', 'declined', 'canceled', 'expired', 'timeout', 'rejected', 'annulé'])
    assert.equal(normalizeStatus(s), 'failed', s);
  for (const s of ['refunded', 'partially_refunded', 'reversed', 'chargeback', 'disputed'])
    assert.equal(normalizeStatus(s), 'reversed', s);
  for (const s of ['complete', 'completed', 'SUCCESSFUL', 'success', 'paid', 'approved'])
    assert.equal(normalizeStatus(s), 'completed', s);
  for (const s of ['processing', 'pending', 'initiated', 'paid_maybe', 'successful-ish', '', null])
    assert.equal(normalizeStatus(s), 'pending', String(s));
});

test('vérificateur : un paiement remboursé après coup -> ne pas livrer', async () => {
  const ver = createVerifier({ provider: { lookup: async r => ({ reference: r, status: 'reversed', rawStatus: 'refunded', amount: money('5000', 'XAF') }) } });
  const r = await ver.check({ reference: 'MP-REMB-1', expectedAmount: 5000 });
  assert.equal(r.verdict, 'NE_PAS_LIVRER');
  assert.equal(r.statut, 'REMBOURSE');
});

test('paiement payé puis remboursé chez le PSP : REVERSED', () => {
  const p = createPayment({ amount: money('5000', 'XAF') });
  assert.equal(applyProviderStatus(p, { status: 'completed', amount: money('5000', 'XAF') }), 'FULFIL');
  applyProviderStatus(p, { status: 'reversed', amount: money('5000', 'XAF') });
  assert.equal(p.status, 'REVERSED');
});

// ---------- plusieurs PSP ----------
// Faux PSP piloté par le test : on décide ce que chaque demande devient.
function fakePsp(name) {
  const book = new Map(); let n = 0;
  return {
    name, book,
    async initiate(p) { const ref = `${name}-${++n}`; p.provider.transactionReference = ref; book.set(ref, 'pending'); p.status = 'PENDING'; return { outcome: 'pending' }; },
    async refresh(p) { const s = book.get(p.provider.transactionReference); return { effect: applyProviderStatus(p, { status: s, amount: money('5000', 'XAF'), reference: p.provider.transactionReference }) }; },
    set(ref, s) { book.set(ref, s); },
  };
}

test('secours refusé tant que la tentative principale est en attente (anti double débit)', async () => {
  const camer = fakePsp('camerpay'), cool = fakePsp('mycoolpay');
  const it = createIntent({ amount: money('5000', 'XAF') });
  assert.equal((await attempt(it, camer)).started, true);
  const r = await attempt(it, cool);
  assert.equal(r.started, false);
  assert.match(r.raison, /encore ouverte/);
  assert.equal(it.attempts.length, 1);
});

test('secours autorisé quand la principale a échoué, livraison une seule fois', async () => {
  const camer = fakePsp('camerpay'), cool = fakePsp('mycoolpay');
  const it = createIntent({ amount: money('5000', 'XAF') });
  await attempt(it, camer);
  camer.set('camerpay-1', 'failed');
  await refreshIntent(it, { camerpay: camer, mycoolpay: cool });
  assert.equal(canFallback(it).ok, true);
  await attempt(it, cool);
  cool.set('mycoolpay-1', 'completed');
  const s1 = await refreshIntent(it, { camerpay: camer, mycoolpay: cool });
  assert.equal(s1.effect, 'FULFIL');
  const s2 = await refreshIntent(it, { camerpay: camer, mycoolpay: cool });
  assert.equal(s2.effect, null);
  assert.equal(it.effects, 1);
});

test('expirée puis succès tardif chez le principal APRÈS bascule : double paiement détecté, plan de remboursement', async () => {
  const camer = fakePsp('camerpay'), cool = fakePsp('mycoolpay');
  const all = { camerpay: camer, mycoolpay: cool };
  const it = createIntent({ amount: money('5000', 'XAF') });
  await attempt(it, camer);
  await refreshIntent(it, all);
  expire(it.attempts[0].payment);                       // délai dépassé après relecture
  await attempt(it, cool);
  cool.set('mycoolpay-1', 'completed');
  const s1 = await refreshIntent(it, all);
  assert.equal(s1.effect, 'FULFIL');
  camer.set('camerpay-1', 'completed');                 // le client avait AUSSI validé chez CamerPay
  const s2 = await refreshIntent(it, all);
  assert.equal(s2.status, 'PAYE_EN_DOUBLE');
  assert.equal(s2.effect, null);                        // on ne livre pas deux fois
  assert.equal(s2.doublons.length, 1);
  assert.equal(s2.doublons[0].action, 'REMBOURSER');
  assert.equal(s2.doublons[0].provider, 'camerpay');
});

test('appel jamais parti (erreur avant envoi) : le secours est permis', async () => {
  const broken = { name: 'camerpay', initiate: async () => { throw new Error('jeton manquant'); } };
  const it = createIntent({ amount: money('5000', 'XAF') });
  const r = await attempt(it, broken);
  assert.equal(r.started, false);
  assert.equal(canFallback(it).ok, true);
});

// ---------- trésorerie ----------
const X = v => money(String(v), 'XAF');

test('rapprochement wallets / PSP : équilibre, manque, excédent', () => {
  const wallets = [{ id: 'm1', balance: X(60000) }, { id: 'm2', balance: X(40000) }];
  assert.equal(reconcileFloat({ wallets, psps: [{ name: 'camerpay', balance: X(70000) }, { name: 'mycoolpay', balance: X(30000) }] })[0].verdict, 'EQUILIBRE');
  const manque = reconcileFloat({ wallets, psps: [{ name: 'camerpay', balance: X(70000) }, { name: 'mycoolpay', balance: X(25000) }] })[0];
  assert.equal(manque.verdict, 'MANQUE');
  assert.equal(manque.ecart, '-5000 XAF');
  const exc = reconcileFloat({ wallets, psps: [{ name: 'camerpay', balance: X(80000) }, { name: 'mycoolpay', balance: X(30000) }], pending: { payouts: [X(5000)] } })[0];
  assert.equal(exc.verdict, 'EXCEDENT');
  assert.equal(exc.ecart, '5000 XAF');
});

test('routage des retraits : part du PSP qui a la liquidité, au-dessus de sa réserve', () => {
  const psps = [{ name: 'camerpay', balance: X(20000), reserve: X(10000), priority: 1 }, { name: 'mycoolpay', balance: X(50000), priority: 2 }];
  assert.equal(routePayout(X(8000), psps).psp, 'camerpay');
  assert.equal(routePayout(X(15000), psps).psp, 'mycoolpay');
  assert.equal(routePayout(X(90000), psps).psp, null);
  assert.equal(routePayout(X(8000), [{ ...psps[0], payoutOk: false }, psps[1]]).psp, 'mycoolpay');
});

test('rééquilibrage : rien sous le seuil, un transfert au-dessus', () => {
  const ok = [{ name: 'camerpay', balance: X(75000) }, { name: 'mycoolpay', balance: X(25000) }];
  assert.deepEqual(planRebalance(ok, { targets: { camerpay: 0.8, mycoolpay: 0.2 } }), []);
  const off = [{ name: 'camerpay', balance: X(40000) }, { name: 'mycoolpay', balance: X(60000) }];
  assert.deepEqual(planRebalance(off, { targets: { camerpay: 0.8, mycoolpay: 0.2 }, minTransfer: X(1000) }), [{ de: 'mycoolpay', vers: 'camerpay', montant: '40000 XAF' }]);
});

// ---------- CamerPay ----------
test('CamerPay : signature du webhook « uuid|invoice_id|status|amount », refus sans secret', () => {
  const secret = 'whsec_test';
  const f = { uuid: 'u-1', invoice_id: 'FACT-1', status: 'completed', amount: '5000' };
  f.signature = crypto.createHmac('sha256', secret).update('u-1|FACT-1|completed|5000').digest('hex');
  assert.equal(camerpayProvider({ token: 't', webhookSecret: secret }).verifyNotification(f), true);
  assert.equal(camerpayProvider({ token: 't', webhookSecret: secret }).verifyNotification({ ...f, amount: '50000' }), false);
  assert.equal(camerpayProvider({ token: 't' }).verifyNotification(f), false);
});

test('CamerPay : création, relecture du statut, Bearer', async () => {
  const seen = [];
  const fetchImpl = async (url, opt) => {
    seen.push([opt.method, url, opt.headers.authorization]);
    if (url.endsWith('/payment/initiate')) return new Response(JSON.stringify({ pay_url: 'https://pay', transaction: { uuid: 'u-9', status: 'pending' } }), { status: 201 });
    if (url.endsWith('/payment/u-9/status')) return new Response(JSON.stringify({ transaction: { status: 'completed', amount: '5000.00', currency: 'XAF' } }), { status: 200 });
    return new Response('{}', { status: 404 });
  };
  const cp = camerpayProvider({ token: 'tok', fetchImpl, callbackUrl: 'https://x/cb', returnUrl: 'https://x/ok' });
  const p = createPayment({ amount: money('5000', 'XAF') });
  const r = await cp.initiate(p);
  assert.equal(r.redirectUrl, 'https://pay');
  assert.equal((await cp.refresh(p)).effect, 'FULFIL');
  assert.equal(p.status, 'PAID');
  assert.equal(seen[0][2], 'Bearer tok');
  assert.equal(await cp.lookup('inconnu'), null);
});
