// Recevoir une notification (webhook) d'un PSP sans se faire avoir.
//
//  1. Signature vérifiée par le traducteur (refus si pas de secret).
//  2. Rejeu bloqué : un même webhook (même PSP, même corps) n'est traité qu'une fois. Utile chez les PSP dont la
//     signature ne contient ni date ni identifiant d'événement (CamerPay) : un vieux webhook valide reste valide.
//  3. Le corps n'est JAMAIS cru : on relit le statut chez le PSP (refresh) avant d'agir.
//
//   const guard = webhookGuard({ store });            // store = memoryStore(), fileStore() ou sqlStore()
//   const v = await guard.accept({ provider: notchpay, rawBody, signature });
//   if (v.ok) await notchpay.refresh(paymentFor(v.body));   // relire, puis décider
import crypto from 'node:crypto';

export function memoryWebhookJournal() {
  const seen = new Set();
  return { async firstSeen(k) { if (seen.has(k)) return false; seen.add(k); return true; } };
}

export function webhookGuard({ store = memoryWebhookJournal() } = {}) {
  if (typeof store.firstSeen !== 'function') throw new Error('webhookGuard : le registre doit avoir firstSeen()');
  return {
    // rawBody : corps BRUT reçu (chaîne ou Buffer). fields : champs déjà lus (formulaire) si le PSP signe des champs.
    async accept({ provider, rawBody = '', signature, fields }) {
      const valid = fields ? provider.verifyNotification(fields, signature) : provider.verifyNotification(rawBody, signature);
      if (!valid) return { ok: false, http: 401, raison: 'Signature invalide ou secret absent : notification ignorée.' };
      const material = fields ? JSON.stringify(Object.keys(fields).sort().map(k => [k, String(fields[k])])) : String(rawBody);
      const key = crypto.createHash('sha256').update(`${provider.name}\n${material}`).digest('hex');
      if (!(await store.firstSeen(key, provider.name)))
        return { ok: false, http: 200, raison: 'Notification déjà reçue (rejeu) : ignorée. Réponds 200 pour que le PSP arrête de renvoyer.' };
      let body = fields || null;
      if (!body) { try { body = JSON.parse(String(rawBody)); } catch { body = null; } }
      return { ok: true, http: 200, body, raison: 'Notification nouvelle et signée. Relis maintenant le statut chez le PSP avant d’agir.' };
    },
  };
}
