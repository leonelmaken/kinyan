// Relevés CSV : Wise, PayPal, banques (UBA, Afriland, SG…), Orange Money exporté en CSV.
// Un seul lecteur, qui reconnaît les colonnes par leur NOM (anglais ou français), pas par leur position.
// Règle : si une colonne indispensable manque (ID, date, montant), on refuse le fichier entier.
// Mieux vaut « je ne sais pas lire ce relevé » qu'un relevé mal lu qui dirait « payé ».
import { money, exponentOf } from './money.mjs';

const norm = s => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/^﻿/, '').replace(/[^a-z0-9]+/g, ' ').trim();

// Noms de colonnes reconnus, du plus sûr au moins sûr.
const COLS = {
  id: ['transferwise id', 'transaction id', 'id de transaction', 'numero de transaction', 'n de transaction', 'reference de la transaction',
       'id transaction', 'transaction reference', 'reference operation', 'id', 'reference'],
  date: ['finished on', 'completed on', 'date', 'date operation', 'date de l operation', 'transaction date', 'date de valeur', 'value date', 'created on'],
  time: ['time', 'heure'],
  tz: ['timezone', 'time zone', 'fuseau horaire'],
  amount: ['gross', 'brut', 'montant brut', 'amount', 'montant', 'target amount after fees', 'target amount', 'montant de la transaction'],
  credit: ['credit', 'credit amount', 'montant credit', 'credits', 'entree', 'encaissement'],
  debit: ['debit', 'debit amount', 'montant debit', 'debits', 'sortie', 'decaissement'],
  currency: ['currency', 'devise', 'target currency', 'monnaie'],
  direction: ['direction', 'sens'],
  status: ['status', 'etat', 'statut'],
  balance: ['running balance', 'balance', 'solde', 'solde apres operation', 'nouveau solde'],
};
const DONE = new Set(['completed', 'complete', 'termine', 'completee', 'complete e', 'reussi', 'reussie', 'success', 'successful', 'succeeded', 'paid', 'paye', 'settled', 'effectue', 'executed', 'booked', 'comptabilise']);
const TZ = { utc: 0, gmt: 0, wat: 60, cet: 60, cest: 120, bst: 60, est: -300, edt: -240, cst: -360, cdt: -300, pst: -480, pdt: -420, mst: -420, mdt: -360 };

function splitCsv(text) {
  const first = text.split(/\r?\n/, 1)[0] || '';
  const sep = [';', '\t', ','].sort((a, b) => first.split(b).length - first.split(a).length)[0];
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c; continue; }
    if (c === '"') q = true;
    else if (c === sep) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.some(c => c.trim()));
}

// « 1 234,56 » « 1,234.56 » « -12.50 » « 5000,00 » → { neg, value: '1234.56' }
export function parseAmount(raw) {
  let s = String(raw ?? '').replace(/[\s  ]/g, '').replace(/[A-Za-z€$£]/g, '');
  if (!s) return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  if (s.startsWith('-')) { neg = true; s = s.slice(1); } else if (s.startsWith('+')) s = s.slice(1);
  if (s.endsWith('-')) { neg = true; s = s.slice(0, -1); }
  const lc = s.lastIndexOf(','), ld = s.lastIndexOf('.');
  if (lc > -1 && ld > -1) s = lc > ld ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  else if (lc > -1) s = /,\d{1,2}$/.test(s) && (s.match(/,/g) || []).length === 1 ? s.replace(',', '.') : s.replace(/,/g, '');
  else if ((s.match(/\./g) || []).length > 1) s = s.replace(/\./g, '');
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  return { neg, value: s };
}

export function toMoney(value, currency) {
  const exp = exponentOf(currency);
  let [i, f = ''] = value.split('.');
  f = f.replace(/0+$/, '');
  if (f.length > exp) return null;                     // plus de décimales que la devise n'en a : suspect, on ignore
  return money(f ? `${i}.${f}` : i, currency);
}

// Dates : 2026-12-03, 2026-12-03 14:05:00, 03/12/2026, 03-12-2026 14:05, 12/03/2026 (américain si le fichier le prouve)
function parseDate(d, t, dayFirst, offsetMin) {
  let y, mo, da, h = 0, mi = 0, se = 0, m;
  const s = String(d).trim();
  if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(s))) [, y, mo, da, h = 0, mi = 0, se = 0] = m;
  else if ((m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(s))) {
    [, da, mo, y, h = 0, mi = 0, se = 0] = m;
    if (!dayFirst) [da, mo] = [mo, da];
  } else return null;
  if (t && (m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(String(t).trim()))) [, h, mi, se = 0] = m;
  const ms = Date.UTC(+y, +mo - 1, +da, +h, +mi, +se) - offsetMin * 60_000;
  return Number.isFinite(ms) && +mo >= 1 && +mo <= 12 && +da >= 1 && +da <= 31 ? new Date(ms).toISOString() : null;
}

// colonnes (facultatif) : un modèle appris, { id: 'Réf. opération', date: 'Date compta', credit: 'Crédit', … }.
// Il remplace les noms connus pour les rôles qu'il précise.
function findHeader(rows, colonnes = null) {
  for (let i = 0; i < Math.min(rows.length, 30); i++) {
    const cells = rows[i].map(norm);
    const pick = k => {
      if (colonnes && colonnes[k]) return cells.indexOf(norm(colonnes[k]));
      if (colonnes && Object.keys(colonnes).length && ['amount', 'credit', 'debit'].includes(k) && (colonnes.amount || colonnes.credit)) return -1;
      for (const a of COLS[k]) { const j = cells.indexOf(a); if (j > -1) return j; } return -1;
    };
    const col = Object.fromEntries(Object.keys(COLS).map(k => [k, pick(k)]));
    if (col.id > -1 && col.date > -1 && (col.amount > -1 || col.credit > -1)) return { at: i, col, names: rows[i] };
  }
  return null;
}

// Identifiant comparable : majuscules, lettres et chiffres seulement. « TRANSFER-123456 » et le « #123456 »
// que voit le client Wise désignent le même virement : on garde la partie chiffrée après un préfixe en lettres.
export function canonicalId(ref) {
  const s = String(ref ?? '').toUpperCase().trim().replace(/^#/, '');
  const m = /^[A-Z_]+-(\d{5,})$/.exec(s);
  return (m ? m[1] : s).replace(/[^A-Z0-9]/g, '');
}

// options : defaultCurrency (si le fichier n'a pas de colonne devise), offset (minutes, si pas de fuseau dans le fichier)
export function parseCsvStatement(text, { defaultCurrency = 'XAF', offset = 0, colonnes = null } = {}) {
  const rows = splitCsv(String(text));
  const h = findHeader(rows, colonnes);
  if (!h) return { ok: false, erreur: "Colonnes introuvables : il faut au moins un identifiant, une date et un montant.", rows: [], ignored: [] };
  const { col } = h;
  const data = rows.slice(h.at + 1);
  const cell = (r, k) => (col[k] > -1 ? (r[col[k]] ?? '').trim() : '');

  // Jour/mois : un nombre > 12 en première position prouve le format européen, en deuxième le format américain.
  let dayFirst = true;
  const firsts = data.map(r => /^(\d{1,2})[/.-](\d{1,2})[/.-]\d{4}/.exec(cell(r, 'date'))).filter(Boolean);
  if (firsts.some(m => +m[2] > 12) && !firsts.some(m => +m[1] > 12)) dayFirst = false;
  else if (!firsts.some(m => +m[1] > 12) && col.tz > -1 && /^(pst|pdt|est|edt|cst|cdt|mst|mdt)$/i.test(cell(data[0] || [], 'tz'))) dayFirst = false;

  const out = [], ignored = [], seen = new Map();
  for (const r of data) {
    const rawId = cell(r, 'id');
    if (!rawId) continue;
    const id = canonicalId(rawId);
    const st = norm(cell(r, 'status'));
    if (col.status > -1 && st && !DONE.has(st)) { ignored.push({ id, raison: `statut « ${cell(r, 'status')} »` }); continue; }
    const tzName = norm(cell(r, 'tz'));
    const off = tzName in TZ ? TZ[tzName] : offset;
    const at = parseDate(cell(r, 'date'), cell(r, 'time'), dayFirst, off);
    let a, sens;
    if (col.credit > -1 || col.debit > -1) {
      const c = parseAmount(cell(r, 'credit')), d = parseAmount(cell(r, 'debit'));
      if (c && +c.value > 0) { a = c; sens = 'recu'; } else if (d && +d.value > 0) { a = d; sens = 'envoye'; }
    } else if ((a = parseAmount(cell(r, 'amount')))) {
      const dir = norm(cell(r, 'direction'));
      sens = dir ? (/^(in|entrant|credit|recu)$/.test(dir) ? 'recu' : 'envoye') : (a.neg ? 'envoye' : 'recu');
    }
    const currency = (cell(r, 'currency') || defaultCurrency).toUpperCase().replace('FCFA', 'XAF');
    let amount = null;
    try { amount = a ? toMoney(a.value, currency) : null; } catch { amount = null; }
    if (!id || !at || !amount || +a.value === 0) { ignored.push({ id, raison: 'ligne incomplète' }); continue; }
    const row = { transactionId: id, at, type: sens === 'recu' ? 'Reçu' : 'Envoyé', sens, amount };
    const sb = parseAmount(cell(r, 'balance'));
    if (sb) { try { const m = toMoney(sb.value, currency); row.solde = sb.neg ? -m.minor : m.minor; } catch { /* solde illisible : pas de contrôle */ } }
    // Même ID sur deux lignes : on ne sait pas laquelle croire, Kinyan refusera de dire « payé ».
    if (seen.has(id)) { seen.get(id).doublon = true; row.doublon = true; }
    seen.set(id, row);
    out.push(row);
  }
  return { ok: true, format: h.names.join(' | ').slice(0, 120), rows: out, ignored };
}

// Signature d'un modèle CSV : la ligne d'en-tête normalisée. Sert à retrouver un modèle appris.
export function csvSignatures(text) {
  return splitCsv(String(text)).slice(0, 30).filter(r => r.length >= 3).map(r => r.map(norm).join('|'));
}

// Ce qu'on peut montrer à une IA sans rien dévoiler : l'en-tête, et pour 3 lignes le TYPE de chaque cellule.
export function csvApercuAnonyme(text) {
  const rows = splitCsv(String(text));
  let at = rows.findIndex(r => r.length >= 3 && r.filter(c => /[a-z]/i.test(c)).length >= r.length / 2);
  if (at < 0) at = 0;
  const type = c => {
    const v = String(c).trim();
    if (!v) return 'VIDE';
    if (/^\d{1,4}[/.-]\d{1,2}[/.-]\d{1,4}([ T]\d{1,2}:\d{2}(:\d{2})?)?$/.test(v)) return 'DATE';
    if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(v)) return 'HEURE';
    if (/^[A-Z]{3}$/.test(v)) return /^(XAF|XOF|EUR|USD|CAD|GBP|FCFA|NGN|GHS|KES)$/.test(v) ? 'DEVISE' : 'CODE3';
    if (parseAmount(v) && /^[-+(]?[\d\s.,\u00a0\u202f]+\)?-?$/.test(v)) return /^[-(]/.test(v) ? 'MONTANT_NEGATIF' : 'NOMBRE';
    if (/^[A-Z0-9_-]{6,}$/i.test(v) && /\d/.test(v)) return 'IDENTIFIANT';
    return 'TEXTE';
  };
  return { entete: rows[at] || [], types: rows.slice(at + 1, at + 4).map(r => r.map(type)) };
}

// Chaîne des soldes d'un CSV : solde(n) = solde(n-1) ± montant, dans l'ordre du fichier ou l'ordre inverse.
// Renvoie null si le fichier n'a pas de soldes exploitables, sinon le nombre de ruptures dans le meilleur sens.
export function ruptureSoldesCsv(rows) {
  const avec = rows.filter(r => typeof r.solde === 'bigint' && !r.doublon);
  if (avec.length < 2 || avec.length < rows.length * 0.9) return null;
  const essai = liste => {
    let n = 0;
    for (let i = 1; i < liste.length; i++) {
      const a = liste[i - 1], b = liste[i];
      if (a.amount.currency !== b.amount.currency) continue;
      const delta = b.sens === 'recu' ? b.amount.minor : -b.amount.minor;
      if (b.solde !== a.solde + delta) n++;
    }
    return n;
  };
  return Math.min(essai(avec), essai([...avec].reverse()));
}
