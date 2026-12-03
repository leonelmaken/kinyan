// Traducteur CamerPay -> Kinyan.
// Écrit d'après le SDK PHP officiel (github.com/camerpay/php-sdk, v1.0.0, lu en déc. 2026). PAS encore testé sur un vrai compte.
//  - base https://camerpay.biz/api, en-tête Authorization: Bearer <jeton>
//  - POST /payment/initiate {amount, merchant_invoice_id, merchant_callback_url, merchant_return_url, payment_method?}
//      -> { pay_url, transaction: { uuid, status, ... } }   (forme exacte de la réponse : à confirmer)
//  - GET  /payment/{uuid}/status -> { transaction: { status, amount, ... } }
//  - POST /payment/{uuid}/refund {amount?, reason?}
//  - webhook : champs uuid, invoice_id, status, amount, signature ; signature = HMAC-SHA256 hexadécimal de
//      « uuid|invoice_id|status|amount » avec le secret du webhook (aussi en en-tête X-CamerPay-Signature)
// Limite relevée : la signature ne contient ni date ni identifiant d'événement -> un vieux webhook valide peut
// être rejoué. Kinyan ne fait donc JAMAIS confiance au corps : il relit le statut (refresh) avant d'agir.
import crypto from 'node:crypto';
import { toDecimal } from '../money.mjs';
import { transition, applyProviderStatus, markUnknown, normalizeStatus, amountFrom } from '../payment.mjs';

export function camerpayProvider({ baseUrl = 'https://camerpay.biz/api', token, webhookSecret, callbackUrl, returnUrl,
  paymentMethod, fetchImpl = fetch, timeoutMs = 30000 }) {
  if (!token) throw new Error('CamerPay : jeton manquant (mets-le dans ton .env)');

  async function call(method, path, body) {
    const r = await fetchImpl(baseUrl.replace(/\/$/, '') + path, { method, signal: AbortSignal.timeout(timeoutMs),
      headers: { authorization: `Bearer ${token}`, accept: 'application/json', 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined });
    let json = null; try { json = await r.json(); } catch { }
    return { status: r.status, json };
  }
  const txOf = j => j?.transaction || j?.data || j;
  const toRemote = t => ({ status: normalizeStatus(t.status), rawStatus: t.status, reference: t.uuid ?? null,
    amount: amountFrom(t.amount, t.currency || 'XAF'), createdAt: t.created_at ?? null, completedAt: t.completed_at ?? t.updated_at ?? null });

  return {
    name: 'camerpay',

    async initiate(p) {
      p.provider.name = 'camerpay';
      if (p.requested.currency !== 'XAF') throw new Error('CamerPay encaisse en XAF');
      let r;
      try { r = await call('POST', '/payment/initiate', { amount: Number(toDecimal(p.requested)), currency: 'XAF',
        merchant_invoice_id: p.id, merchant_callback_url: callbackUrl, merchant_return_url: returnUrl,
        ...(paymentMethod ? { payment_method: paymentMethod } : {}) }); }
      catch { markUnknown(p, 'coupure réseau pendant la création'); return { outcome: 'unknown' }; }
      if (r.status >= 200 && r.status < 300) {
        const t = txOf(r.json);
        p.provider.transactionReference = t?.uuid ?? r.json?.uuid ?? null;
        transition(p, 'PENDING', 'paiement créé chez CamerPay');
        return { outcome: 'pending', redirectUrl: r.json?.pay_url ?? null };
      }
      if (r.status === 402) { transition(p, 'FAILED', 'quota CamerPay dépassé'); return { outcome: 'failed', error: r.json }; }
      if (r.status >= 500) { markUnknown(p, `erreur ${r.status} CamerPay`); return { outcome: 'unknown' }; }
      transition(p, 'FAILED', `${r.status} ${r.json?.message || ''}`.trim());
      return { outcome: 'failed', error: r.json };
    },

    // Sans uuid CamerPay (réponse perdue), aucune recherche par merchant_invoice_id n'est documentée :
    // on ne sait pas, et on ne relance pas tout seul.
    async recover(p) {
      if (!p.provider.transactionReference) return { outcome: 'not_found', safeToRetry: false, effect: null };
      return this.refresh(p);
    },

    async refresh(p) {
      if (!p.provider.transactionReference) return this.recover(p);
      const t = await this.lookup(p.provider.transactionReference);
      if (!t) return { outcome: 'not_found', safeToRetry: false, effect: null };
      return { outcome: 'found', effect: applyProviderStatus(p, t) };
    },

    async lookup(reference) {
      const r = await call('GET', `/payment/${encodeURIComponent(reference)}/status`);
      if (r.status === 404) return null;
      if (r.status < 200 || r.status >= 300) throw new Error(`CamerPay : lecture impossible (${r.status})`);
      const t = txOf(r.json);
      return t ? toRemote({ uuid: reference, ...t }) : null;
    },

    async refund(p, { amount, reason } = {}) {
      if (!p.provider.transactionReference) throw new Error('Remboursement impossible : pas de référence CamerPay');
      const r = await call('POST', `/payment/${encodeURIComponent(p.provider.transactionReference)}/refund`,
        { ...(amount ? { amount: Number(toDecimal(amount)) } : {}), ...(reason ? { reason } : {}) });
      return { ok: r.status >= 200 && r.status < 300, status: r.status, body: r.json };
    },

    // fields = champs reçus (formulaire ou JSON). Pas de secret = on refuse tout (fail closed).
    verifyNotification(fields, headerSignature) {
      if (!webhookSecret) return false;
      const f = fields || {};
      const sig = String(f.signature || headerSignature || '');
      if (!f.uuid || !f.invoice_id || !f.status || f.amount == null || !sig) return false;
      const expected = crypto.createHmac('sha256', webhookSecret).update(`${f.uuid}|${f.invoice_id}|${f.status}|${f.amount}`).digest();
      let got; try { got = Buffer.from(sig.trim(), 'hex'); } catch { return false; }
      return got.length === expected.length && crypto.timingSafeEqual(got, expected);
    },
  };
}
