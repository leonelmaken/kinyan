import { test } from 'node:test';
import assert from 'node:assert/strict';
import { money, toDecimal, split, convert, format, createPayment, applyProviderStatus, markUnknown, expire,
  recordSettlement, reconcile, totals, createMandate, authorize } from '../src/index.mjs';

test('argent : XAF sans décimales, USDC à 6 décimales', () => {
  assert.equal(toDecimal(money('5000', 'XAF')), '5000');
  assert.throws(() => money('5000.50', 'XAF'), /0 décimale/);
  assert.equal(toDecimal(money('12.5', 'USDC')), '12.500000');
});

test('argent : répartition exacte 10 000 / 3', () => {
  const parts = split(money('10000', 'XAF'), 3).map(toDecimal);
  assert.deepEqual(parts, ['3334', '3333', '3333']);
});

test('argent : conversion EUR -> XAF à la parité fixe 655,957', () => {
  assert.equal(format(convert(money('100', 'EUR'), 'XAF', '655.957')), '65596 XAF');
  assert.equal(format(convert(money('65596', 'XAF'), 'USDC', '0.00178')), '116.760880 USDC');
});

test('paiement : livraison une seule fois, même si le succès arrive 20 fois', () => {
  const p = createPayment({ amount: money('5000', 'XAF') });
  let fulfil = 0;
  for (let i = 0; i < 20; i++) if (applyProviderStatus(p, { status: 'completed', amount: money('5000', 'XAF') }) === 'FULFIL') fulfil++;
  assert.equal(fulfil, 1); assert.equal(p.status, 'PAID'); assert.equal(p.effects, 1);
});

test('paiement : timeout = INCONNU, jamais ÉCHOUÉ', () => {
  const p = createPayment({ amount: money('5000', 'XAF') });
  markUnknown(p); assert.equal(p.status, 'UNKNOWN');
});

test('paiement : succès après expiration -> revue humaine, pas de livraison silencieuse', () => {
  const p = createPayment({ amount: money('5000', 'XAF') });
  applyProviderStatus(p, { status: 'pending' }); expire(p);
  assert.equal(applyProviderStatus(p, { status: 'completed', amount: money('5000', 'XAF') }), null);
  assert.equal(p.status, 'NEEDS_REVIEW');
});

test('paiement : montant différent -> revue, pas de livraison', () => {
  const p = createPayment({ amount: money('5000', 'XAF') });
  assert.equal(applyProviderStatus(p, { status: 'completed', amount: money('50', 'XAF') }), null);
  assert.equal(p.status, 'NEEDS_REVIEW');
});

test('paiement : « échoué » après « payé » ne change rien', () => {
  const p = createPayment({ amount: money('5000', 'XAF') });
  applyProviderStatus(p, { status: 'completed' }); applyProviderStatus(p, { status: 'failed' });
  assert.equal(p.status, 'PAID');
});

test('registre : règlement en stablecoin avec écart de change détecté', () => {
  const p = createPayment({ type: 'inttransfer', amount: money('65596', 'XAF') });
  applyProviderStatus(p, { status: 'completed', amount: money('65596', 'XAF') });
  // Attendu : 65 596 XAF x 0,00178 = 116,76 USDC. Réglé : 110 USDC brut (-5,8 %).
  recordSettlement(p, { gross: money('110', 'USDC'), fee: money('1', 'USDC'), net: money('109', 'USDC'), fxRate: '0.00178', batchId: 'B1' });
  const codes = reconcile([p]).map(i => i.code);
  assert.deepEqual(codes, ['ECART_DE_CHANGE']);
});

test('registre : argent reçu pour un paiement non payé, règlement manquant, net incohérent', () => {
  const ghost = createPayment({ amount: money('5000', 'XAF') });
  recordSettlement(ghost, { gross: money('5000', 'XAF'), fee: money('100', 'XAF'), net: money('4800', 'XAF'), batchId: 'B2' });
  const late = createPayment({ amount: money('3000', 'XAF') });
  applyProviderStatus(late, { status: 'completed' });
  late.history.at(-1).at = new Date(Date.now() - 6 * 86400000).toISOString();
  const codes = reconcile([ghost, late]).map(i => i.code).sort();
  assert.deepEqual(codes, ['NET_INCOHERENT', 'REGLEMENT_MANQUANT', 'REGLE_MAIS_PAS_PAYE']);
  assert.equal(totals([ghost, late]).XAF.regle_net, '4800 XAF');
});

test('mandat IA : autorise, demande un humain, refuse', () => {
  const m = createMandate({ agentId: 'assistant-compta', currency: 'XAF', maxPerPayment: '50000', maxPerDay: '100000',
    humanApprovalAbove: '20000', allowedCounterparties: ['ENEO', 'CAMWATER'], expiresAt: Date.now() + 86400000, purpose: 'factures du mois' });
  const req = (amount, counterparty, idempotencyKey = 'k1') => ({ amount: money(amount, 'XAF'), counterparty, type: 'billpay', idempotencyKey });
  assert.equal(authorize(m, req('15000', 'ENEO'), { spentToday: money('0', 'XAF') }).decision, 'ALLOW');
  assert.equal(authorize(m, req('30000', 'ENEO'), { spentToday: money('0', 'XAF') }).decision, 'NEEDS_HUMAN');
  assert.equal(authorize(m, req('15000', 'INCONNU'), { spentToday: money('0', 'XAF') }).decision, 'DENY');
  assert.equal(authorize(m, req('15000', 'ENEO'), { spentToday: money('90000', 'XAF') }).decision, 'DENY');
  assert.equal(authorize(m, req('15000', 'ENEO', null), { spentToday: money('0', 'XAF') }).decision, 'DENY');
});
