// Traducteur CamPay -> Kinyan. CamPay ne parle pas GSMA : ce module le traduit.
// Points CamPay non documentés publiquement (à confirmer sur un compte démo) : format exact de la signature
// des notifications, refus ou non d'une external_reference déjà utilisée, forme de l'historique.
import crypto from 'node:crypto';
import { toDecimal } from '../money.mjs';
import { transition, applyProviderStatus, markUnknown, normalizeStatus, amountFrom } from '../payment.mjs';

export function campayProvider({ baseUrl = 'https://demo.campay.net', username, password, webhookKey, fetchImpl = fetch, timeoutMs = 20000 }) {
  let token = null, tokenExp = 0;

  async function auth(force = false) {
    if (!force && token && Date.now() < tokenExp - 30_000) return token;
    const r = await fetchImpl(`${baseUrl}/api/token/`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }), signal: AbortSignal.timeout(timeoutMs) });
    if (r.status !== 200) throw new Error(`CamPay : authentification refusée (${r.status})`);
    const j = await r.json(); token = j.token; tokenExp = Date.now() + Number(j.expires_in || 3600) * 1000; return token;
  }
  async function call(method, path, body) {
    for (const retry of [false, true]) {
      const r = await fetchImpl(baseUrl + path, { method, signal: AbortSignal.timeout(timeoutMs),
        headers: { 'content-type': 'application/json', authorization: `Token ${await auth(retry)}` }, body: body ? JSON.stringify(body) : undefined });
      if (r.status === 401 && !retry) continue;             // jeton expiré : rien n'a été créé, relancer est sûr
      let json = null; try { json = await r.json(); } catch { }
      return { status: r.status, json };
    }
  }
  const toRemote = t => ({ status: normalizeStatus(t.status), reference: t.reference, amount: amountFrom(t.amount, t.currency) });

  return {
    name: 'campay',

    async initiate(p) {
      p.provider.name = 'campay';
      if (p.requested.currency !== 'XAF') throw new Error('CamPay encaisse en XAF');
      const from = p.debitParty.find(x => x.key === 'msisdn')?.value;
      let r;
      try { r = await call('POST', '/api/collect/', { amount: toDecimal(p.requested), currency: 'XAF', from,
        description: p.metadata.description || `Paiement ${p.id}`, external_reference: p.id }); }
      catch { markUnknown(p, 'coupure réseau pendant la collecte'); return { outcome: 'unknown' }; }
      if (r.status === 200) { p.provider.transactionReference = r.json.reference; transition(p, 'PENDING', 'collecte acceptée'); return { outcome: 'pending' }; }
      if (r.status >= 500) { markUnknown(p, `erreur ${r.status} CamPay`); return { outcome: 'unknown' }; }
      transition(p, 'FAILED', `${r.json?.error_code || r.status} ${r.json?.message || ''}`.trim());
      return { outcome: 'failed', error: r.json };
    },

    // Sans référence CamPay (réponse perdue) : chercher notre external_reference dans l'historique.
    // CamPay ne garantissant pas le refus des doublons, on ne relance JAMAIS la collecte automatiquement.
    async recover(p) {
      const r = await call('POST', '/api/history/', {});
      const hit = r.status === 200 ? (r.json?.data || []).find(t => t.external_reference === p.id) : null;
      if (!hit) return { outcome: 'not_found', safeToRetry: false };
      p.provider.transactionReference = hit.reference;
      return { outcome: 'recovered', effect: applyProviderStatus(p, toRemote(hit)) };
    },

    async refresh(p) {
      if (!p.provider.transactionReference) return this.recover(p);
      const r = await call('GET', `/api/transaction/${encodeURIComponent(p.provider.transactionReference)}/`);
      return r.status === 200 ? { effect: applyProviderStatus(p, toRemote(r.json)) } : { effect: null };
    },

    // Lecture seule d'un paiement par sa référence CamPay. null = inconnu sur CE compte.
    async lookup(reference) {
      const r = await call('GET', `/api/transaction/${encodeURIComponent(reference)}/`);
      // Constaté en bac à sable (déc. 2026) : référence au mauvais format -> 403 « Invalid transaction reference »,
      // référence au bon format mais inconnue -> 404 « Not found ».
      if (r.status === 404 || (r.status === 400 && !r.json?.status)) return null;
      if (r.status === 403 && /invalid transaction reference/i.test(r.json?.message || '')) return null;
      if (r.status !== 200) throw new Error(`CamPay : lecture impossible (${r.status})`);
      return { ...toRemote(r.json), rawStatus: r.json.status, createdAt: r.json.created_at ?? null, completedAt: r.json.updated_at ?? null };
    },

    // Notification : vérifier la signature (refus si clé absente), puis appeler refresh() — jamais le corps reçu.
    verifyNotification(query) {
      if (!webhookKey) return false;                         // pas de clé = on refuse tout (fail closed)
      const parts = String(query.signature || '').split('.');
      if (parts.length !== 3) return false;
      try { if (JSON.parse(Buffer.from(parts[0], 'base64url')).alg !== 'HS256') return false; } catch { return false; }
      const expected = crypto.createHmac('sha256', webhookKey).update(`${parts[0]}.${parts[1]}`).digest();
      const got = Buffer.from(parts[2], 'base64url');
      return got.length === expected.length && crypto.timingSafeEqual(got, expected);
    },
  };
}
