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
export function memoryStore() {
  const used = new Map();
  return { get: ref => used.get(ref) ?? null, claim(ref, info) { if (used.has(ref)) return false; used.set(ref, info); return true; } };
}

export function fileStore(path) {
  let used = {};
  try { used = JSON.parse(fs.readFileSync(path, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  return {
    get: ref => used[ref] ?? null,
    claim(ref, info) {
      if (used[ref]) return false;
      used[ref] = info;
      const tmp = `${path}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(used, null, 2));
      fs.renameSync(tmp, path);                              // écriture atomique : pas de fichier à moitié écrit
      return true;
    },
  };
}

const clean = ref => String(ref ?? '').trim();
// Clé du registre : majuscules, sans espaces ni tirets. « mp-12 34 » et « MP1234 » sont le MÊME reçu.
const keyOf = ref => clean(ref).toUpperCase().replace(/[\s\-_.]/g, '');

export function createVerifier({ provider, store = memoryStore(), maxAgeHours = 72, now = () => Date.now() }) {
  if (!provider?.lookup) throw new Error('Le fournisseur doit savoir lire un paiement (lookup)');
  const no = (raison, extra = {}) => ({ verdict: VERDICTS.NE_PAS_LIVRER, raison, ...extra });

  return {
    async check({ reference, expectedAmount, currency = 'XAF', cashier = null }) {
      const ref = clean(reference);
      if (ref.length < 4) return no('Référence vide ou trop courte. Demande au client la référence de son reçu.');
      let expected;
      try { expected = money(String(expectedAmount), currency); } catch { return no('Montant attendu invalide.'); }

      const key = keyOf(ref);
      const already = store.get(key);
      if (already) return no(`Cette référence a déjà servi le ${new Date(already.at).toLocaleString('fr-FR')}. Un même reçu ne paie qu'une fois.`, { deja: already });

      let t;
      try { t = await provider.lookup(ref); }
      catch { return { verdict: VERDICTS.ATTENDRE, raison: 'Impossible de joindre le service de paiement. Ne livre pas encore, réessaie dans une minute.' }; }

      if (!t) return no("Aucun paiement avec cette référence sur TON compte. La capture ou le SMS montré n'est pas une preuve.");
      if (t.status === 'failed') return no(`Le paiement a échoué ou a été annulé (${t.rawStatus ?? 'échec'}).`);
      if (t.status !== 'completed') return { verdict: VERDICTS.ATTENDRE, raison: "Le client n'a pas encore validé avec son code. Attends la confirmation, puis vérifie à nouveau." };
      if (!t.amount) return no('Le service ne donne pas le montant : vérification impossible.');
      if (t.amount.currency !== expected.currency) return no(`Devise différente : reçu ${format(t.amount)}, attendu ${format(expected)}.`);
      if (t.amount.minor < expected.minor) return no(`Montant insuffisant : reçu ${format(t.amount)}, attendu ${format(expected)}.`, { recu: toDecimal(t.amount) });

      const when = Date.parse(t.completedAt || t.createdAt || '');
      if (Number.isFinite(when) && now() - when > maxAgeHours * 3600_000)
        return no(`Paiement trop ancien (${new Date(when).toLocaleDateString('fr-FR')}). Un vieux reçu peut être réutilisé : demande un nouveau paiement.`);

      // Dernière barrière : on « consomme » la référence. Si une autre caisse l'a prise entre-temps, on refuse.
      const info = { at: new Date(now()).toISOString(), montant: toDecimal(t.amount), devise: t.amount.currency, caisse: cashier };
      if (!store.claim(key, info)) return no('Cette référence vient juste d\'être utilisée à une autre caisse.');
      const plus = t.amount.minor > expected.minor ? ` (le client a payé ${format(t.amount)}, plus que prévu)` : '';
      return { verdict: VERDICTS.LIVRER, raison: `Argent bien reçu sur ton compte : ${format(t.amount)}${plus}.`, recu: toDecimal(t.amount) };
    },
  };
}

// Faux fournisseur pour essayer l'outil sans compte ni clé. Références de démonstration :
//   DEMO-OK-5000 (payé 5000), DEMO-ATTENTE, DEMO-ECHEC, DEMO-VIEUX (payé il y a 10 jours), tout le reste = inconnu
export function demoProvider({ now = () => Date.now() } = {}) {
  const table = {
    'DEMO-OK-5000':  { status: 'completed', rawStatus: 'complete', amount: money('5000', 'XAF'), completedAt: () => new Date(now()).toISOString() },
    'DEMO-OK-15000': { status: 'completed', rawStatus: 'complete', amount: money('15000', 'XAF'), completedAt: () => new Date(now()).toISOString() },
    'DEMO-ATTENTE':  { status: 'pending', rawStatus: 'pending', amount: money('5000', 'XAF') },
    'DEMO-ECHEC':    { status: 'failed', rawStatus: 'failed', amount: money('5000', 'XAF') },
    'DEMO-VIEUX':    { status: 'completed', rawStatus: 'complete', amount: money('5000', 'XAF'), completedAt: () => new Date(now() - 10 * 86400_000).toISOString() },
  };
  return {
    name: 'demo',
    async lookup(ref) {
      const t = table[ref.toUpperCase()];
      return t ? { ...t, reference: ref, completedAt: t.completedAt?.() ?? null } : null;
    },
  };
}
