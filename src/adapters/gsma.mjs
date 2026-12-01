// Traducteur pour tout fournisseur conforme au standard GSMA Mobile Money API (v1.2).
// Un seul traducteur = tous les fournisseurs qui parlent GSMA.
//  - X-CorrelationID = id du paiement Kinyan : un 2e envoi est rejeté « DuplicateRequest », jamais débité deux fois
//  - réponse perdue : GET /responses/{clientCorrelationId} retrouve la ressource créée
//  - statut : GET /requeststates/{serverCorrelationId} puis GET /transactions/{reference}
import { toDecimal } from '../money.mjs';
import { transition, applyProviderStatus, markUnknown, normalizeStatus, amountFrom } from '../payment.mjs';

export function gsmaProvider({ baseUrl, headers = {}, callbackUrl = null, paths = {}, fetchImpl = fetch, timeoutMs = 20000 }) {
  const P = { responses: '/responses', requestStates: '/requeststates', transactions: '/transactions', ...paths };

  async function call(method, path, { body, correlationId } = {}) {
    const h = { 'content-type': 'application/json', accept: 'application/json', ...headers };
    if (correlationId) h['X-CorrelationID'] = correlationId;
    if (callbackUrl && method === 'POST') h['X-Callback-URL'] = callbackUrl;
    const url = path.startsWith('http') ? path : baseUrl + path;
    const r = await fetchImpl(url, { method, headers: h, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs) });
    let json = null; try { json = await r.json(); } catch { }
    return { status: r.status, json };
  }

  const toRemote = tx => ({ status: normalizeStatus(tx.transactionStatus), reference: tx.transactionReference,
    amount: amountFrom(tx.amount, tx.currency) });

  async function readTransaction(p, ref) {
    const r = await call('GET', `${P.transactions}/${encodeURIComponent(ref)}`);
    if (r.status === 200) return applyProviderStatus(p, toRemote(r.json));
    return null;
  }

  return {
    name: 'gsma',

    // Lance le paiement. Ne relance JAMAIS un appel dont le résultat est incertain.
    async initiate(p) {
      p.provider.name = 'gsma';
      const body = { amount: toDecimal(p.requested), currency: p.requested.currency,
        debitParty: p.debitParty, creditParty: p.creditParty, descriptionText: p.metadata.description,
        requestingOrganisationTransactionReference: p.id };
      let r;
      try { r = await call('POST', `${P.transactions}/type/${p.type}`, { body, correlationId: p.id }); }
      catch { markUnknown(p, 'coupure réseau pendant l\'envoi'); return { outcome: 'unknown' }; }

      if (r.status === 200 || r.status === 201 || r.status === 202) {
        const rs = r.json || {};
        p.provider.serverCorrelationId = rs.serverCorrelationId || null;
        if (rs.objectReference) p.provider.transactionReference = rs.objectReference;
        if (rs.transactionReference) return { outcome: 'accepted', effect: applyProviderStatus(p, toRemote(rs)) };
        if (rs.status === 'failed') { transition(p, 'FAILED', rs.errorReference?.errorCode || 'refusé'); return { outcome: 'failed' }; }
        transition(p, 'PENDING', 'accepté par le fournisseur');
        return { outcome: 'pending' };
      }
      if (r.status >= 500) { markUnknown(p, `erreur ${r.status} du fournisseur`); return { outcome: 'unknown' }; }
      if (r.json?.errorCode === 'DuplicateRequest' || /duplicate/i.test(r.json?.errorCode || '')) return this.recover(p);
      transition(p, 'FAILED', `${r.json?.errorCategory || 'erreur'} ${r.json?.errorCode || r.status}`);
      return { outcome: 'failed', error: r.json };
    },

    // Réponse perdue : retrouver ce que le fournisseur a créé avec notre clientCorrelationId.
    async recover(p) {
      const r = await call('GET', `${P.responses}/${encodeURIComponent(p.id)}`);
      if (r.status === 404) return { outcome: 'not_found', safeToRetry: true };   // rien n'est arrivé chez le fournisseur
      if (r.status === 200 && r.json?.link) {
        const t = await call('GET', r.json.link);
        if (t.status === 200) return { outcome: 'recovered', effect: applyProviderStatus(p, toRemote(t.json)) };
      }
      return { outcome: 'unknown' };
    },

    // Relire le statut réel. À appeler sur notification, par le job de rapprochement, et avant toute expiration.
    async refresh(p) {
      if (p.provider.transactionReference) return { effect: await readTransaction(p, p.provider.transactionReference) };
      if (p.provider.serverCorrelationId) {
        const r = await call('GET', `${P.requestStates}/${encodeURIComponent(p.provider.serverCorrelationId)}`);
        if (r.status === 200) {
          if (r.json.objectReference) p.provider.transactionReference = r.json.objectReference;
          if (r.json.status === 'completed' && r.json.objectReference) return { effect: await readTransaction(p, r.json.objectReference) };
          if (r.json.status === 'failed') { transition(p, 'FAILED', r.json.errorReference?.errorCode || 'refusé'); return { effect: null }; }
          return { effect: null };
        }
      }
      return this.recover(p);
    },
  };
}
