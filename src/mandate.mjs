// Mandat de paiement pour agents IA. Un agent n'hérite jamais des droits de l'humain : il reçoit
// un mandat limité (montant, plafond du jour, bénéficiaires, durée), et au-delà d'un seuil, un humain valide.
import crypto from 'node:crypto';
import { money, add } from './money.mjs';

export function createMandate({ agentId, currency, maxPerPayment, maxPerDay, humanApprovalAbove,
  allowedCounterparties = [], allowedTypes = ['merchantpay', 'billpay'], expiresAt, purpose }) {
  for (const [k, v] of Object.entries({ agentId, currency, maxPerPayment, maxPerDay, expiresAt, purpose }))
    if (v == null) throw new Error(`Mandat incomplet : ${k} manquant`);
  const m = v => money(String(v), currency);
  return Object.freeze({
    id: crypto.randomUUID(), agentId, currency, purpose,
    maxPerPayment: m(maxPerPayment), maxPerDay: m(maxPerDay),
    humanApprovalAbove: humanApprovalAbove == null ? null : m(humanApprovalAbove),
    allowedCounterparties: Object.freeze([...allowedCounterparties]), allowedTypes: Object.freeze([...allowedTypes]),
    expiresAt: new Date(expiresAt).toISOString(), createdAt: new Date().toISOString(),
  });
}

// request : { amount: money, counterparty, type, idempotencyKey }
// spentToday : money déjà engagé aujourd'hui par cet agent sous ce mandat
// Retourne { decision: 'ALLOW' | 'NEEDS_HUMAN' | 'DENY', reasons: [...], audit }
export function authorize(mandate, request, { spentToday, now = new Date() } = {}) {
  const deny = [], human = [];
  if (now > new Date(mandate.expiresAt)) deny.push('mandat expiré');
  if (!request.idempotencyKey) deny.push('clé d\'idempotence absente : un agent qui réessaie paierait deux fois');
  if (request.amount.currency !== mandate.currency) deny.push(`devise ${request.amount.currency} hors mandat (${mandate.currency})`);
  if (!mandate.allowedTypes.includes(request.type)) deny.push(`type ${request.type} non autorisé`);
  if (mandate.allowedCounterparties.length && !mandate.allowedCounterparties.includes(request.counterparty))
    deny.push(`bénéficiaire ${request.counterparty} hors liste`);
  if (!deny.length) {
    if (request.amount.minor > mandate.maxPerPayment.minor) deny.push('dépasse le maximum par paiement');
    const after = add(spentToday || money(0n, mandate.currency, { minor: true }), request.amount);
    if (after.minor > mandate.maxPerDay.minor) deny.push('dépasse le plafond du jour');
    if (mandate.humanApprovalAbove && request.amount.minor > mandate.humanApprovalAbove.minor) human.push('au-dessus du seuil de validation humaine');
  }
  const decision = deny.length ? 'DENY' : human.length ? 'NEEDS_HUMAN' : 'ALLOW';
  return { decision, reasons: [...deny, ...human],
    audit: { at: now.toISOString(), mandateId: mandate.id, agentId: mandate.agentId, purpose: mandate.purpose,
      counterparty: request.counterparty, type: request.type, amount: `${request.amount.minor} ${request.amount.currency}`,
      idempotencyKey: request.idempotencyKey || null, decision } };
}
