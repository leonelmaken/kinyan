// Temps réel par SMS : le téléphone du commerçant transmet à Kinyan chaque SMS de son opérateur
// (« Vous avez reçu 15 000 FCFA… ID de transaction : … »). Kinyan en tire l'ID, le montant et le sens.
//
// Prudence : un SMS peut être imité (faux expéditeur). Un paiement connu seulement par SMS ne vaut « payé »
// que sous un plafond fixé par le commerçant ; au-dessus, il faut le relevé. Le relevé, quand il arrive,
// confirme le SMS ; s'il le contredit, l'ID est marqué en double et Kinyan refuse.
// Formats écrits d'après les SMS MTN MoMo et Orange Money courants : à confirmer avec de vrais SMS.
import { parseAmount, toMoney, canonicalId } from './statement-csv.mjs';

// Expéditeurs reconnus. Un SMS d'un autre expéditeur (un numéro ordinaire) est ignoré.
const EXPEDITEURS = [
  { operateur: 'mtn', re: /^(mobile\s*money|momo|mtn\s*momo|mtnmomo|mtn mobile money|mtn)$/i },
  { operateur: 'orange', re: /^(orange\s*money|orangemoney|om|orange)$/i },
];
const RECU = /(vous\s+avez\s+re[cç]u|re[cç]u\s+de|avez\s+re[cç]u|you\s+have\s+received|received\s+\d|d[ée]p[ôo]t\s+(?:de|re[cç]u)|cr[ée]dit[ée]\s+de)/i;
const ENVOYE = /(vous\s+avez\s+(?:envoy[ée]|transf[ée]r[ée]|pay[ée]|retir[ée])|transfert\s+de\s+[\d\s.,]+\s*(?:f\s?cfa|fcfa|xaf)\s+(?:vers|[àa])|retrait|you\s+have\s+(?:sent|paid|withdrawn)|paiement\s+(?:de|effectu))/i;
const MONTANT = /(\d[\d\s.,  ]*)\s*(f\s?cfa|fcfa|xaf)/gi;
// ID : « ID de transaction : 20014285682 », « Transaction Id: 20014285682 », « Ref: MP231203.1530.A12345 »
const ID = /(?:id\s*(?:de\s*)?(?:la\s*)?transaction|transaction\s*id|id\s*transaction|txn\s*id|r[ée]f(?:[ée]rence)?|trans\.?\s*id|\bid)\s*[:#.]?\s*([A-Z0-9][A-Z0-9.\-]{5,29})/i;

export function parseSmsPaiement({ from, text, receivedStamp } = {}) {
  const exp = String(from ?? '').trim();
  const op = EXPEDITEURS.find(e => e.re.test(exp));
  if (!op) return { ok: false, raison: 'expéditeur inconnu' };
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (t.length < 20 || t.length > 1000) return { ok: false, raison: 'SMS trop court ou trop long' };
  const r = RECU.test(t), e = ENVOYE.test(t);
  if (r === e) return { ok: false, raison: r ? 'SMS ambigu (reçu et envoyé)' : "pas un SMS de paiement" };
  const idm = ID.exec(t);
  if (!idm) return { ok: false, raison: 'ID de transaction introuvable' };
  const transactionId = canonicalId(idm[1].replace(/[.\-]+$/, ''));
  if (transactionId.length < 6) return { ok: false, raison: 'ID de transaction trop court' };
  // Montant : celui qui suit « reçu »/« envoyé » ; à défaut le premier du SMS (le solde vient après).
  const montants = [...t.matchAll(MONTANT)].map(m => ({ i: m.index, a: parseAmount(m[1]) })).filter(x => x.a && !x.a.neg);
  if (!montants.length) return { ok: false, raison: 'montant introuvable' };
  const ancre = (r ? RECU : ENVOYE).exec(t).index;
  const choisi = montants.find(x => x.i >= ancre) || montants[0];
  let amount;
  try { amount = toMoney(choisi.a.value, 'XAF'); } catch { return { ok: false, raison: 'montant illisible' }; }
  if (amount.minor <= 0n) return { ok: false, raison: 'montant nul' };
  const ms = Number(receivedStamp);
  const at = new Date(Number.isFinite(ms) && ms > 1e12 ? ms : Date.now()).toISOString();
  return { ok: true, operateur: op.operateur, sens: r ? 'recu' : 'envoye', amount, transactionId, at };
}
