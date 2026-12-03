// Plusieurs prestataires (PSP) pour UN paiement du client : principal + secours.
//
// Le danger : la tentative chez le PSP principal tarde (le client n'a pas encore tapé son code, ou la réponse
// s'est perdue). On bascule vers le secours. Le client valide les DEUX demandes sur son téléphone : il paie deux fois.
// « Le PSP principal ne répond pas » ne veut pas dire « la demande n'existe pas ».
//
// Règles appliquées ici :
//  1. Une intention = ce que le client doit payer. Chaque essai chez un PSP = une tentative (un paiement Kinyan).
//  2. Pas de nouvelle tentative tant qu'une tentative précédente est ouverte (en attente ou inconnue),
//     sauf si elle est PROUVÉE morte : échec, expirée après relecture, ou jamais arrivée chez le PSP.
//  3. La livraison est déclenchée UNE seule fois par intention, même si deux tentatives finissent payées.
//  4. Deux tentatives payées = double paiement détecté : la seconde part dans un plan de remboursement.
//
// Kinyan ne déplace pas l'argent : il décide « oui / non / attends » et dit quoi rembourser. C'est ton code,
// avec tes comptes chez tes PSP, qui exécute.
import crypto from 'node:crypto';
import { createPayment, OPEN } from './payment.mjs';
import { format } from './money.mjs';

export function createIntent({ amount, type = 'merchantpay', debitParty = [], creditParty = [], metadata = {}, id } = {}) {
  if (!amount?.currency) throw new Error('amount doit être créé avec money()');
  return {
    id: id || crypto.randomUUID(), amount, type, debitParty, creditParty, metadata,
    attempts: [],                // [{ provider, payment, startedAt, reachedProvider }]
    fulfilled: false, effects: 0,
    history: [{ at: new Date().toISOString(), event: 'intention créée' }],
  };
}

const log = (intent, event) => intent.history.push({ at: new Date().toISOString(), event });

// Une tentative est « morte » seulement si on en a la preuve.
function provenDead(a) {
  const s = a.payment.status;
  if (s === 'FAILED' || s === 'EXPIRED' || s === 'REVERSED') return true;
  if (s === 'CREATED' && a.reachedProvider === false) return true;   // l'appel n'est jamais parti
  return false;
}

// Peut-on lancer une tentative chez un autre PSP ? Répond { ok, raison }.
export function canFallback(intent) {
  if (intent.fulfilled) return { ok: false, raison: 'Intention déjà payée : aucune nouvelle tentative.' };
  const open = intent.attempts.filter(a => !provenDead(a));
  const paid = intent.attempts.find(moneyIn);
  if (paid) return { ok: false, raison: `Déjà payé chez ${paid.provider}.` };
  const risky = open.find(a => OPEN.includes(a.payment.status) || a.payment.status === 'NEEDS_REVIEW');
  if (risky) return { ok: false, raison: `La tentative chez ${risky.provider} est encore ouverte (${risky.payment.status}). Relis son statut ou attends son expiration : basculer maintenant peut faire payer le client deux fois.` };
  return { ok: true, raison: intent.attempts.length ? 'Toutes les tentatives précédentes sont prouvées mortes.' : 'Première tentative.' };
}

// Lance une tentative chez `provider` (un adaptateur Kinyan : campay, notchpay, camerpay, gsma…).
// Refuse si canFallback dit non. Retourne { started, raison, attempt, result }.
export async function attempt(intent, provider) {
  const gate = canFallback(intent);
  if (!gate.ok) return { started: false, raison: gate.raison };
  const payment = createPayment({ type: intent.type, amount: intent.amount, debitParty: intent.debitParty,
    creditParty: intent.creditParty, metadata: { ...intent.metadata, intentId: intent.id, attempt: intent.attempts.length + 1 } });
  const a = { provider: provider.name, payment, startedAt: new Date().toISOString(), reachedProvider: null };
  intent.attempts.push(a);
  log(intent, `tentative ${intent.attempts.length} chez ${provider.name}`);
  let result;
  try { result = await provider.initiate(payment); }
  catch (e) { a.reachedProvider = false; log(intent, `tentative chez ${provider.name} non envoyée : ${e.message}`); return { started: false, raison: e.message, attempt: a }; }
  a.reachedProvider = true;
  return { started: true, attempt: a, result, ...settle(intent) };
}

// Relit toutes les tentatives encore ouvertes chez leur PSP, puis tranche.
// Les tentatives expirées sont relues aussi : un succès tardif chez le PSP principal, après bascule,
// est exactement le double paiement qu'on cherche.
export async function refreshIntent(intent, providersByName) {
  for (const a of intent.attempts) {
    if (!['CREATED', 'PENDING', 'UNKNOWN', 'EXPIRED', 'PAID'].includes(a.payment.status) || a.reachedProvider === false) continue;
    const p = providersByName[a.provider];
    if (!p?.refresh) continue;
    try { await p.refresh(a.payment); } catch { /* panne de lecture : on ne conclut rien */ }
  }
  return settle(intent);
}

// Décide à partir de l'état des tentatives. effect = 'FULFIL' une seule fois dans la vie de l'intention.
// doublons = tentatives payées en trop, à rembourser (la première payée est gardée).
// L'argent est reçu quand le PSP a confirmé : PAID, ou NEEDS_REVIEW avec un montant confirmé (succès tardif).
const moneyIn = a => a.payment.status === 'PAID' || (a.payment.status === 'NEEDS_REVIEW' && a.payment.confirmed != null);
export function settle(intent) {
  const paid = intent.attempts.filter(moneyIn);
  // On garde la tentative qui a déclenché la livraison (la première confirmée dans le TEMPS), pas la première créée.
  if (paid.length && !intent.retenu) intent.retenu = paid[0].payment.id;
  const kept = paid.find(a => a.payment.id === intent.retenu) || paid[0];
  const doublons = paid.filter(a => a !== kept).map(a => ({ provider: a.provider, paymentId: a.payment.id,
    reference: a.payment.provider.transactionReference, montant: format(a.payment.confirmed || a.payment.requested),
    action: 'REMBOURSER', raison: `double paiement : déjà payé chez ${kept.provider}` }));
  if (doublons.length && !intent.doubleLogged) { intent.doubleLogged = true; log(intent, `DOUBLE PAIEMENT détecté (${paid.length} tentatives payées)`); }
  let effect = null;
  if (paid.length && !intent.fulfilled) { intent.fulfilled = true; intent.effects++; effect = 'FULFIL'; log(intent, `payé chez ${kept.provider} : livrer`); }
  const status = paid.length ? (doublons.length ? 'PAYE_EN_DOUBLE' : 'PAYE')
    : intent.attempts.some(a => !provenDead(a)) ? 'EN_COURS' : intent.attempts.length ? 'ECHEC' : 'NOUVEAU';
  return { status, effect, doublons, retenu: kept ? { provider: kept.provider, paymentId: kept.payment.id } : null };
}
