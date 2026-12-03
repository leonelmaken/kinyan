// « Vérifie avant de livrer » : le marchand ne croit ni la capture d'écran, ni le SMS montré par le client.
// Il demande à SON fournisseur de paiement. Trois réponses possibles, pensées pour un vendeur pressé :
//   LIVRER         — l'argent est arrivé sur ton compte, au bon montant, et cette référence n'a jamais servi
//   ATTENDRE       — paiement en cours, ou on n'arrive pas à joindre le fournisseur : ne donne rien pour l'instant
//   NE_PAS_LIVRER  — pas de paiement, paiement échoué, mauvais montant, ou référence déjà utilisée
// Règle d'or : en cas de doute ou de panne, on ne dit JAMAIS « LIVRER » (fail closed).
import fs from 'node:fs';
import { money, toDecimal, format } from './money.mjs';

export const VERDICTS = Object.freeze({ LIVRER: 'LIVRER', ATTENDRE: 'ATTENDRE', NE_PAS_LIVRER: 'NE_PAS_LIVRER' });

// Registre des références déjà « encaissées » : empêche de montrer deux fois le même vrai reçu.
// claim() est synchrone (vérifier + écrire sans await entre les deux) : sûr dans un seul processus Node.
// Plusieurs serveurs ou caisses sur des machines différentes -> base de données avec contrainte UNIQUE.
// Le registre garde aussi des « notes » (première attente vue, refus donné) : elles servent au délai
// d'attente et à l'alerte « l'argent est arrivé après un refus ». Les notes ne bloquent jamais un paiement.
export function memoryStore() {
  const used = new Map();
  const notes = new Map();
  return {
    get: ref => used.get(ref) ?? null,
    claim(ref, info) { if (used.has(ref)) return false; used.set(ref, info); return true; },
    getNote: ref => notes.get(ref) ?? null,
    setNote(ref, info) { notes.set(ref, { ...(notes.get(ref) ?? {}), ...info }); },
    firstSeen(k) { const kk = `webhook:${k}`; if (notes.has(kk)) return false; notes.set(kk, true); return true; },
  };
}

export function fileStore(path) {
  let used = {};
  try { used = JSON.parse(fs.readFileSync(path, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const NOTES = '__notes';                                 // les clés de reçus n'ont jamais de « _ » : pas de collision
  const save = () => {
    const tmp = `${path}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(used, null, 2));
    fs.renameSync(tmp, path);                              // écriture atomique : pas de fichier à moitié écrit
  };
  return {
    get: ref => (ref === NOTES ? null : used[ref] ?? null),
    claim(ref, info) {
      if (ref === NOTES || used[ref]) return false;
      used[ref] = info;
      save();
      return true;
    },
    getNote: ref => used[NOTES]?.[ref] ?? null,
    firstSeen(k) { const kk = `webhook:${k}`; if (used[NOTES]?.[kk]) return false; used[NOTES] = { ...(used[NOTES] ?? {}), [kk]: new Date().toISOString() }; save(); return true; },
    setNote(ref, info) { used[NOTES] = { ...(used[NOTES] ?? {}), [ref]: { ...(used[NOTES]?.[ref] ?? {}), ...info } }; save(); },
  };
}

// Pourquoi un paiement a échoué, en mots de commerçant (statut brut du fournisseur).
function whyFailed(raw) {
  const s = String(raw ?? '').toLowerCase();
  if (/expir/.test(s)) return { code: 'EXPIRE', raison: "Le paiement a expiré : le client n'a pas validé à temps. Demande-lui de payer à nouveau." };
  if (/cancel/.test(s)) return { code: 'ANNULE', raison: 'Le client a annulé le paiement. Rien n\'est arrivé sur ton compte.' };
  return { code: 'ECHEC', raison: "Le paiement a été refusé (solde insuffisant, code faux ou erreur de l'opérateur). Rien n'est arrivé sur ton compte." };
}

const clean = ref => String(ref ?? '').trim();
// Clé du registre : majuscules, sans espaces ni tirets. « mp-12 34 » et « MP1234 » sont le MÊME reçu.
const keyOf = ref => clean(ref).toUpperCase().replace(/[\s\-_.]/g, '');

export function createVerifier({ provider, store = memoryStore(), maxAgeHours = 72, pendingTimeoutMinutes = 15, now = () => Date.now(), timeZone = 'Africa/Douala' }) {
  const quand = d => new Date(d).toLocaleString('fr-FR', { timeZone, dateStyle: 'short', timeStyle: 'short' });
  const jour = d => new Date(d).toLocaleDateString('fr-FR', { timeZone });
  if (!provider?.lookup) throw new Error('Le fournisseur doit savoir lire un paiement (lookup)');
  const no = (raison, extra = {}) => ({ verdict: VERDICTS.NE_PAS_LIVRER, raison, ...extra });
  const getNote = async key => (typeof store.getNote === 'function' ? store.getNote(key) : null);
  const setNote = async (key, info) => { if (typeof store.setNote === 'function') await store.setNote(key, info); };
  const refuse = async (key, code, raison, extra = {}) => {      // un refus est noté : si l'argent arrive plus tard, on prévient
    await setNote(key, { refusedAt: new Date(now()).toISOString(), refusedFor: code });
    return no(raison, { statut: code, ...extra });
  };

  return {
    async check({ reference, expectedAmount, currency = 'XAF', cashier = null }) {
      const ref = clean(reference);
      if (ref.length < 4) return no('Référence vide ou trop courte. Demande au client la référence de son reçu.', { statut: 'REF_INVALIDE' });
      let expected;
      try { expected = money(String(expectedAmount), currency); } catch { return no('Montant attendu invalide.', { statut: 'MONTANT_INVALIDE' }); }

      const key = keyOf(provider.canonical ? provider.canonical(ref) : ref);   // « TRANSFER-123 » et « #123 » : un seul reçu
      const already = await store.get(key);
      if (already) return no(`Cette référence a déjà servi le ${quand(already.at)}. Un même reçu ne paie qu'une fois.`, { statut: 'DEJA_UTILISE', deja: already });

      let t;
      try { t = await provider.lookup(ref); }
      catch { return { verdict: VERDICTS.ATTENDRE, raison: 'Impossible de joindre le service de paiement. Ne livre pas encore, réessaie dans une minute.' }; }

      if (!t) return no("Aucun paiement avec cette référence sur TON compte. La capture ou le SMS montré n'est pas une preuve.", { statut: 'INCONNU' });
      if (t.status === 'failed') { const f = whyFailed(t.rawStatus); return refuse(key, f.code, f.raison); }
      if (t.status === 'reversed') return refuse(key, 'REMBOURSE', "Ce paiement a été remboursé ou contesté : l'argent n'est plus sur ton compte. Ne livre pas.");
      if (t.status !== 'completed') {
        // Attente : depuis quand ? Date du fournisseur si elle existe, sinon la première fois qu'on l'a vue en attente.
        const note = await getNote(key);
        let since = Date.parse(t.createdAt || '');
        if (!Number.isFinite(since)) since = Date.parse(note?.pendingSince || '');
        if (!Number.isFinite(since)) { since = now(); await setNote(key, { pendingSince: new Date(since).toISOString() }); }
        const minutes = Math.floor((now() - since) / 60_000);
        if (minutes >= pendingTimeoutMinutes)
          return refuse(key, 'ABANDON', `Le client n'a pas validé depuis ${minutes} min. Ne livre pas. Si l'argent arrive plus tard, une nouvelle vérification te le dira.`, { attenteMinutes: minutes });
        return { verdict: VERDICTS.ATTENDRE, statut: 'EN_ATTENTE', attenteMinutes: minutes,
          raison: `Le client n'a pas encore validé avec son code (depuis ${minutes} min). Attends la confirmation, puis vérifie à nouveau.` };
      }
      if (!t.amount) return no('Le service ne donne pas le montant : vérification impossible.', { statut: 'MONTANT_INCONNU' });
      if (t.amount.currency !== expected.currency) return no(`Devise différente : reçu ${format(t.amount)}, attendu ${format(expected)}.`, { statut: 'DEVISE' });
      if (t.amount.minor < expected.minor) return no(`Montant insuffisant : reçu ${format(t.amount)}, attendu ${format(expected)}.`, { statut: 'MONTANT_INSUFFISANT', recu: toDecimal(t.amount) });

      const when = Date.parse(t.completedAt || t.createdAt || '');
      if (Number.isFinite(when) && now() - when > maxAgeHours * 3600_000)
        return no(`Paiement trop ancien (${jour(when)}). Un vieux reçu peut être réutilisé : demande un nouveau paiement.`, { statut: 'TROP_ANCIEN' });

      // Dernière barrière : on « consomme » la référence. Si une autre caisse l'a prise entre-temps, on refuse.
      const info = { at: new Date(now()).toISOString(), montant: toDecimal(t.amount), devise: t.amount.currency, caisse: cashier };
      if (!(await store.claim(key, info))) return no('Cette référence vient juste d\'être utilisée à une autre caisse.', { statut: 'DEJA_UTILISE' });
      const plus = t.amount.minor > expected.minor ? ` (le client a payé ${format(t.amount)}, plus que prévu)` : '';
      const ok = { verdict: VERDICTS.LIVRER, statut: 'PAYE', raison: `Argent bien reçu sur ton compte : ${format(t.amount)}${plus}.`, recu: toDecimal(t.amount) };
      // Succès tardif : on avait dit « ne livre pas » (attente trop longue, expiré…) et l'argent est arrivé ensuite.
      const note = await getNote(key);
      if (note?.refusedAt)
        ok.alerte = `Ce paiement avait été refusé le ${quand(note.refusedAt)}, puis l'argent est arrivé. Si le client est reparti sans marchandise, rappelle-le.`;
      return ok;
    },
  };
}

// Faux fournisseur pour essayer l'outil sans compte ni clé. Références de démonstration :
//   DEMO-OK-5000 (payé 5000), DEMO-ATTENTE, DEMO-ECHEC, DEMO-EXPIRE, DEMO-ANNULE,
//   DEMO-ABANDON (en attente depuis 20 min), DEMO-VIEUX (payé il y a 10 jours), tout le reste = inconnu
export function demoProvider({ now = () => Date.now() } = {}) {
  const table = {
    'DEMO-OK-5000':  { status: 'completed', rawStatus: 'complete', amount: money('5000', 'XAF'), completedAt: () => new Date(now()).toISOString() },
    'DEMO-OK-15000': { status: 'completed', rawStatus: 'complete', amount: money('15000', 'XAF'), completedAt: () => new Date(now()).toISOString() },
    'DEMO-ATTENTE':  { status: 'pending', rawStatus: 'pending', amount: money('5000', 'XAF') },
    'DEMO-ECHEC':    { status: 'failed', rawStatus: 'failed', amount: money('5000', 'XAF') },
    'DEMO-EXPIRE':   { status: 'failed', rawStatus: 'expired', amount: money('5000', 'XAF') },
    'DEMO-ANNULE':   { status: 'failed', rawStatus: 'canceled', amount: money('5000', 'XAF') },
    'DEMO-ABANDON':  { status: 'pending', rawStatus: 'pending', amount: money('5000', 'XAF'), createdAt: () => new Date(now() - 20 * 60_000).toISOString() },
    'DEMO-VIEUX':    { status: 'completed', rawStatus: 'complete', amount: money('5000', 'XAF'), completedAt: () => new Date(now() - 10 * 86400_000).toISOString() },
  };
  return {
    name: 'demo',
    async lookup(ref) {
      const t = table[ref.toUpperCase()];
      return t ? { ...t, reference: ref, completedAt: t.completedAt?.() ?? null, createdAt: t.createdAt?.() ?? null } : null;
    },
  };
}
