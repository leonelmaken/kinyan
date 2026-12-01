// Traducteur Notch Pay -> Kinyan.
// Faits vérifiés dans la doc officielle (developer.notchpay.co, déc. 2026) :
//  - base https://api.notchpay.co, en-tête Authorization: <clé publique> (test_… ou live_…)
//  - POST /payments  {amount, currency, phone|email, reference, description, callback} -> transaction + authorization_url
//  - GET  /payments/{reference} -> transaction {reference, amount, currency, status, created_at, completed_at}
//  - statuts : pending, processing, complete, failed, canceled, expired
//  - webhook : en-tête X-Notch-Signature = HMAC-SHA256 hexadécimal du CORPS BRUT avec le secret du webhook
// Non documenté (à confirmer en bac à sable) : refus ou non d'une `reference` déjà utilisée.
import crypto from 'node:crypto';
import { toDecimal } from '../money.mjs';
import { transition, applyProviderStatus, markUnknown, normalizeStatus, amountFrom } from '../payment.mjs';

export function notchpayProvider({ baseUrl = 'https://api.notchpay.co', publicKey, webhookSecret, callbackUrl, fetchImpl = fetch, timeoutMs = 20000 }) {
  if (!publicKey) throw new Error('Notch Pay : clé publique manquante (mets-la dans ton .env)');

  async function call(method, path, body) {
    const r = await fetchImpl(baseUrl + path, { method, signal: AbortSignal.timeout(timeoutMs),
      headers: { 'content-type': 'application/json', accept: 'application/json', authorization: publicKey },
      body: body ? JSON.stringify(body) : undefined });
    let json = null; try { json = await r.json(); } catch { }
    return { status: r.status, json };
  }
  const toRemote = t => ({ status: normalizeStatus(t.status), rawStatus: t.status, reference: t.reference,
    amount: amountFrom(t.amount, t.currency), createdAt: t.created_at ?? null, completedAt: t.completed_at ?? null });

  return {
    name: 'notchpay',

    async initiate(p) {
      p.provider.name = 'notchpay';
      const phone = p.debitParty.find(x => x.key === 'msisdn')?.value;
      let r;
      try { r = await call('POST', '/payments', { amount: Number(toDecimal(p.requested)), currency: p.requested.currency,
        phone, reference: p.id, description: p.metadata.description || `Paiement ${p.id}`, callback: callbackUrl }); }
      catch { markUnknown(p, 'coupure réseau pendant la création'); return { outcome: 'unknown' }; }
      if (r.status === 200 || r.status === 201) {
        p.provider.transactionReference = r.json?.transaction?.reference ?? null;
        transition(p, 'PENDING', 'paiement créé chez Notch Pay');
        return { outcome: 'pending', redirectUrl: r.json?.authorization_url ?? null };
      }
      if (r.status >= 500) { markUnknown(p, `erreur ${r.status} Notch Pay`); return { outcome: 'unknown' }; }
      transition(p, 'FAILED', `${r.status} ${r.json?.message || ''}`.trim());
      return { outcome: 'failed', error: r.json };
    },

    // Constaté en mode test (déc. 2026) : GET /payments/{ref} ne trouve QUE la référence Notch Pay (trx.…),
    // pas la nôtre. Réponse perdue = pas de référence Notch Pay -> on ne sait pas, et on ne relance pas tout seul.
    async recover(p) {
      if (!p.provider.transactionReference) return { outcome: 'not_found', safeToRetry: false, effect: null };
      return this.refresh(p);
    },

    async refresh(p) {
      if (!p.provider.transactionReference) return this.recover(p);
      const t = await this.lookup(p.provider.transactionReference);
      if (!t) return { outcome: 'not_found', safeToRetry: false, effect: null };
      p.provider.transactionReference = t.reference;
      return { outcome: 'found', effect: applyProviderStatus(p, t) };
    },

    // Lecture seule d'un paiement par sa référence. null = inconnu sur CE compte.
    async lookup(reference) {
      const r = await call('GET', `/payments/${encodeURIComponent(reference)}`);
      if (r.status === 404) return null;
      if (r.status < 200 || r.status >= 300) throw new Error(`Notch Pay : lecture impossible (${r.status})`);
      const t = r.json?.transaction || r.json?.data;
      return t ? toRemote(t) : null;
    },

    // rawBody = corps BRUT (Buffer ou chaîne), pas le JSON reparsé. Pas de secret = on refuse tout.
    verifyNotification(rawBody, signature) {
      if (!webhookSecret || !signature) return false;
      const expected = crypto.createHmac('sha256', webhookSecret).update(rawBody).digest();
      let got; try { got = Buffer.from(String(signature).trim(), 'hex'); } catch { return false; }
      return got.length === expected.length && crypto.timingSafeEqual(got, expected);
    },
  };
}
