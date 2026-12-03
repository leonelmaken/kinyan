// Temps réel par SMS : le téléphone du commerçant transmet à Kinyan chaque SMS de son opérateur
// (« Vous avez reçu 15 000 FCFA… ID de transaction : … »). Kinyan en tire l'ID, le montant et le sens.
//
// Prudence : un SMS peut être imité (faux expéditeur). Un paiement connu seulement par SMS ne vaut « payé »
// que sous un plafond fixé par le commerçant ; au-dessus, il faut le relevé. Le relevé, quand il arrive,
// confirme le SMS ; s'il le contredit, l'ID est marqué en double et Kinyan refuse.
// MTN MoMo et alerte UBA : calés sur de vrais SMS (déc. 2026). Orange Money : format courant, à confirmer.
import { parseAmount, toMoney, canonicalId } from './statement-csv.mjs';

// Expéditeurs reconnus. Un SMS d'un autre expéditeur (un numéro ordinaire) est ignoré.
const EXPEDITEURS = [
  { operateur: 'mtn', re: /^(mobile\s*money|momo|mtn\s*momo|mtnmomo|mtn mobile money|mtn|mtn\s*cameroon)$/i },
  { operateur: 'orange', re: /^(orange\s*money|orangemoney|om|orange)$/i },
  { operateur: 'uba', re: /^(uba|uba\s*cameroon|ubacameroon)$/i, banque: true },
];
const RECU = /(vous\s+avez\s+re[cç]u|re[cç]u\s+de|avez\s+re[cç]u|you\s+have\s+received|received\s+\d|d[ée]p[ôo]t\s+(?:de|re[cç]u)|cr[ée]dit[ée]\s+de)/i;
const ENVOYE = /(vous\s+avez\s+(?:envoy[ée]|transf[ée]r[ée]|pay[ée]|retir[ée])|transfert\s+de\s+[\d\s.,]+\s*(?:f\s?cfa|fcfa|xaf)\s+(?:vers|[àa])|retrait|you\s+have\s+(?:sent|paid|withdrawn)|paiement\s+(?:de|effectu))/i;
const MONTANT = /(\d[\d\s.,  ]*)\s*(f\s?cfa|fcfa|xaf)/gi;
// ID : « ID de transaction : 20014285682 », « Transaction Id: 20014285682 », « Ref: MP231203.1530.A12345 »
// Numéro du payeur (Cameroun : 9 chiffres commençant par 6, avec ou sans 237). On n'en garde que les 4 derniers chiffres.
const TEL = /(?<![\d])(?:\+?237)?(6\d{8})(?!\d)/;
const ID = /(?:financial\s+transaction\s+id|id\s*(?:de\s*)?(?:la\s*)?transaction|transaction\s*id|id\s*transaction|txn\s*id|r[ée]f(?:[ée]rence)?|trans\.?\s*id|\bid)\s*[:#.]?\s*([A-Z0-9][A-Z0-9.\-]{5,29})/i;

// Alerte bancaire UBA (vraie forme observée) :
//   « CREDIT|DEBIT Amount: XAF1,010.00 Account: 110XXXXXXX71 Desc: B2W/300120040432617/2376…/MTNMONEYCM Date: … Bal: … »
// Pas d'« ID de transaction » : on prend la première référence de 10 chiffres ou plus de « Desc » qui n'est pas un numéro de téléphone.
function alerteBanque(t, op, receivedStamp) {
  const sens = /^\s*credit\b/i.test(t) ? 'recu' : /^\s*debit\b/i.test(t) ? 'envoye' : null;
  if (!sens) return { ok: false, raison: "pas une alerte de crédit ou de débit" };
  const am = /amount\s*:\s*(XAF|FCFA)\s*([\d.,\s]+)/i.exec(t);
  const a = am && parseAmount(am[2]);
  if (!a) return { ok: false, raison: 'montant introuvable' };
  const desc = (/desc\s*:\s*(.+?)(?:\s+date\s*:|$)/i.exec(t) || [])[1] || '';
  const ref = (desc.match(/\d{10,}/g) || []).find(x => !/^237\d{9}$/.test(x));
  if (!ref) return { ok: false, raison: 'référence introuvable' };
  let amount; try { amount = toMoney(a.value, 'XAF'); } catch { return { ok: false, raison: 'montant illisible' }; }
  const ms = Number(receivedStamp);
  return { ok: true, operateur: op.operateur, sens, amount, transactionId: canonicalId(ref), at: new Date(Number.isFinite(ms) && ms > 1e12 ? ms : Date.now()).toISOString() };
}

export function parseSmsPaiement({ from, text, receivedStamp } = {}) {
  const exp = String(from ?? '').trim();
  const op = EXPEDITEURS.find(e => e.re.test(exp));
  if (!op) return { ok: false, raison: 'expéditeur inconnu' };
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (t.length < 20 || t.length > 1000) return { ok: false, raison: 'SMS trop court ou trop long' };
  if (op.banque) return alerteBanque(t, op, receivedStamp);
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
  // Payeur : le premier numéro après « reçu … de ». Il sert à vérifier que le client qui colle l'ID est bien celui qui a payé.
  const tel = r ? TEL.exec(t.slice(ancre)) : null;
  return { ok: true, operateur: op.operateur, sens: r ? 'recu' : 'envoye', amount, transactionId, at, payeur4: tel ? tel[1].slice(-4) : null };
}

// Le client (ou le caissier) colle le SMS ENTIER au lieu de recopier l'ID : on en tire l'ID de transaction.
// MTN (« Financial Transaction Id: 20049699050 »), Orange (« ID transaction: CI261203.1530.A12345 »), banque (« Ref: … »).
// Même règle, recopiée telle quelle dans la page de caisse et dans l'extension WooCommerce (JS et PHP).
export function idDepuisTexte(texte) {
  const t = String(texte ?? '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  const m = /(?:financial\s+transaction\s+id|transaction\s*id|id\s*(?:de\s*)?(?:la\s*)?transaction|txn\s*id|trans\.?\s*id|r[ée]f(?:[ée]rence)?)\s*[:#.]?\s*([A-Z0-9][A-Z0-9.\-]{5,29})/i.exec(t);
  if (m) return m[1].replace(/[.\-]+$/, '');
  if (t.length <= 40 && !/\s/.test(t)) return t;                       // déjà un ID
  const nums = (t.match(/\d{9,15}/g) || []).filter(n => !/^(?:237)?6\d{8}$/.test(n));
  return nums[0] || '';
}
