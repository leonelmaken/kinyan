// Le modèle de paiement Kinyan, aligné sur le standard GSMA Mobile Money API :
//  - id        = clientCorrelationId (X-CorrelationID) : créé AVANT l'appel, réutilisé à chaque réessai
//  - serverCorrelationId / transactionReference : références du fournisseur
//  - debitParty / creditParty : listes { key, value } (msisdn, walletid, accountid…)
//  - trois montants : demandé, confirmé par le fournisseur, réglé (voir ledger.mjs)
import crypto from 'node:crypto';
import { money, equals } from './money.mjs';

export const TYPES = ['merchantpay', 'billpay', 'disbursement', 'transfer', 'inttransfer', 'reversal'];

// Transitions autorisées. Tout le reste est refusé.
const ALLOWED = {
  CREATED: ['PENDING', 'UNKNOWN', 'PAID', 'FAILED', 'NEEDS_REVIEW'],
  PENDING: ['PAID', 'FAILED', 'EXPIRED', 'NEEDS_REVIEW'],
  UNKNOWN: ['PENDING', 'PAID', 'FAILED', 'EXPIRED', 'NEEDS_REVIEW'],
  EXPIRED: ['NEEDS_REVIEW'],
  NEEDS_REVIEW: ['PAID', 'FAILED', 'REVERSED'],
  PAID: ['REVERSED'],
  FAILED: [],
  REVERSED: [],
};
export const FINAL = ['PAID', 'FAILED', 'REVERSED'];
export const OPEN = ['CREATED', 'PENDING', 'UNKNOWN'];

export function createPayment({ type = 'merchantpay', amount, debitParty = [], creditParty = [], quote = null, metadata = {}, id } = {}) {
  if (!TYPES.includes(type)) throw new Error(`Type inconnu : ${type}`);
  if (!amount?.currency) throw new Error('amount doit être créé avec money()');
  if (amount.minor <= 0n) throw new Error('Montant nul interdit');
  return {
    id: id || crypto.randomUUID(),          // = clientCorrelationId GSMA
    type, status: 'CREATED',
    requested: amount, confirmed: null, settlements: [],
    debitParty, creditParty, quote, metadata,
    provider: { name: null, serverCorrelationId: null, transactionReference: null },
    history: [{ at: new Date().toISOString(), from: null, to: 'CREATED', reason: 'création' }],
    effects: 0,
  };
}

// Change l'état seulement si la transition est permise. Retourne true si l'état a changé.
export function transition(p, to, reason) {
  if (!(ALLOWED[p.status] || []).includes(to)) return false;
  p.history.push({ at: new Date().toISOString(), from: p.status, to, reason });
  p.status = to;
  return true;
}

// Statut normalisé d'un fournisseur : { status: 'pending'|'completed'|'failed'|'reversed', amount: money|null, reference }
// RÈGLE : n'appeler qu'avec un statut RELU chez le fournisseur, jamais avec le corps d'une notification.
// Retourne 'FULFIL' quand l'appli doit livrer — une seule fois dans la vie du paiement.
export function applyProviderStatus(p, remote) {
  if (remote.reference && !p.provider.transactionReference) p.provider.transactionReference = remote.reference;
  // Tant que le paiement n'est pas confirmé, un montant 0 veut dire « pas encore connu » (vu chez CamPay) :
  // on ne compare les montants qu'à partir du moment où il y a un vrai montant ou une confirmation.
  const amountKnown = remote.amount && (remote.amount.minor !== 0n || remote.status === 'completed');
  if (amountKnown && !equals(remote.amount, p.requested)) {
    transition(p, 'NEEDS_REVIEW', `montant fournisseur ${remote.amount.minor} ${remote.amount.currency} ≠ demandé`);
    return null;
  }
  if (remote.status === 'completed') {
    p.confirmed = remote.amount || p.requested;
    if (transition(p, 'PAID', 'confirmé par le fournisseur')) { p.effects++; return 'FULFIL'; }
    transition(p, 'NEEDS_REVIEW', 'succès arrivé après expiration');
    return null;
  }
  if (remote.status === 'failed') { transition(p, 'FAILED', 'refusé par le fournisseur'); return null; }
  if (remote.status === 'reversed') {                       // remboursé ou contesté APRÈS coup chez le fournisseur
    if (!transition(p, 'REVERSED', 'remboursé ou contesté chez le fournisseur')) transition(p, 'NEEDS_REVIEW', 'remboursement signalé sur un paiement non payé');
    return null;
  }
  if (remote.status === 'pending') transition(p, 'PENDING', 'en attente chez le fournisseur');
  return null;
}

// Appel réseau incertain (timeout, coupure, 5xx) : on ne sait pas. Jamais FAILED.
export const markUnknown = (p, why = 'réponse perdue') => transition(p, 'UNKNOWN', why);

// Expiration : à appeler APRÈS avoir relu le statut chez le fournisseur.
export const expire = (p, why = 'délai dépassé, toujours en attente après relecture') => transition(p, 'EXPIRED', why);

// Statut brut d'un fournisseur -> 'completed' | 'failed' | 'reversed' | 'pending'.
// Règle fail-closed : « payé » seulement sur un mot EXACT connu. Un mot inconnu reste « en attente ».
// (v0.3 lisait « unsuccessful », « incomplete » ou « unpaid » comme payés : une recherche de sous-chaîne.)
const SUCCESS_WORDS = new Set(['complete', 'completed', 'success', 'successful', 'succeeded', 'paid', 'approved', 'settled', 'accepted_paid']);
export function normalizeStatus(raw) {
  const s = String(raw || '').toLowerCase().trim();
  if (/(unsucc|not.?succ|non.?succ|incomplet|unpaid|not.?paid|fail|declin|reject|cancel|expir|error|refus|denied|abort|void|annul|timeout|timed.?out)/.test(s)) return 'failed';
  if (/(refund|revers|chargeback|disput|rembours)/.test(s)) return 'reversed';
  if (SUCCESS_WORDS.has(s.replace(/[\s-]+/g, '_'))) return 'completed';
  return 'pending';
}

// Les fournisseurs écrivent parfois « 100.00 » même pour le FCFA (0 décimale) : on retire seulement des zéros
// inutiles. « 100.50 » en FCFA reste une erreur, car ce n'est pas un montant FCFA valide.
export const amountFrom = (value, currency) => {
  if (value == null || value === '' || !currency) return null;
  let s = String(value).trim();
  if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
  return money(s, currency);
};
