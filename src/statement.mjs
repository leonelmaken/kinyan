// Relevé Mobile Money : vérifier un paiement SANS agrégateur.
//
// Le commerçant télécharge son relevé (appli MoMo > Relevé, PDF) et l'importe. Kinyan lit chaque ligne
// et sait ensuite répondre « cet ID de transaction est-il bien un ARGENT REÇU sur mon compte ? ».
// L'ID de transaction est le numéro à 9-12 chiffres que le client voit dans son SMS de confirmation.
//
// Ce que ça prouve : l'argent apparaît dans le relevé que le commerçant a lui-même téléchargé.
// Limite honnête : un texte de relevé peut être modifié avant import. C'est pourquoi l'import demande un
// code gérant distinct du code caisse, et pourquoi Kinyan refuse les débits et les doublons d'ID.
import { money } from './money.mjs';
import { canonicalId, parseAmount, toMoney } from './statement-csv.mjs';

const MOIS = { 'janv': 1, 'jan': 1, 'févr': 2, 'fevr': 2, 'fév': 2, 'feb': 2, 'mars': 3, 'mar': 3, 'avr': 4, 'apr': 4, 'mai': 5, 'may': 5,
  'juin': 6, 'jun': 6, 'juil': 7, 'jul': 7, 'août': 8, 'aout': 8, 'aug': 8, 'sept': 9, 'sep': 9, 'oct': 10, 'nov': 11, 'déc': 12, 'dec': 12 };
const TYPES = ['Utilisateur MoMo', 'BANK TO MOMO', 'MOMO TO BANK', 'Encaisser', 'Paiement', 'Retrait', 'Débit', 'GIMAC', 'Transfert', 'Dépôt'];

// « 3 déc. 2026 12:06 » en tête de ligne
const DATE = /^\s*(\d{1,2})\s+([a-zéûA-Z]+)\.?\s+(\d{4})\s+(\d{1,2}):(\d{2})/;
// montant signé immédiatement suivi de l'ID de transaction : « +20200  20014285682 »
const MONTANT_ID = /(?:^|\s)([+-]\d{1,3}(?:[   ]\d{3})+|[+-]\d+)\s+(\d{9,12})(?=\s|$)/;

// text : le texte du relevé, une ligne par ligne du tableau (pdftotext -layout, ou linesFromPdfItems ci-dessous).
// offset : fuseau des heures du relevé (Cameroun : UTC+1, pas d'heure d'été).
export function parseMomoStatement(text, { currency = 'XAF', offset = '+01:00' } = {}) {
  const rows = [], ignored = [], seen = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const d = DATE.exec(line);
    if (!d) continue;
    const m = MONTANT_ID.exec(line.slice(d[0].length));
    const mois = MOIS[d[2].toLowerCase().replace(/\.$/, '')];
    if (!m || !mois) { ignored.push(line.trim().slice(0, 60)); continue; }
    const iso = `${d[3]}-${String(mois).padStart(2, '0')}-${d[1].padStart(2, '0')}T${d[4].padStart(2, '0')}:${d[5]}:00${offset}`;
    const at = new Date(iso);
    if (Number.isNaN(at.getTime())) { ignored.push(line.trim().slice(0, 60)); continue; }
    const reste = line.slice(d[0].length).trim();
    const type = TYPES.find(t => reste.toLowerCase().startsWith(t.toLowerCase())) || 'Autre';
    const brut = m[1].replace(/[   ]/g, '');
    const row = { transactionId: m[2], at: at.toISOString(), type, sens: brut.startsWith('+') ? 'recu' : 'envoye',
      amount: money(brut.slice(1), currency) };
    // Colonnes après l'ID : frais, taxe, solde. Elles servent au contrôle de conformité (chaîne des soldes).
    const apres = reste.slice(reste.indexOf(m[0]) + m[0].length).trim().split(/\s{2,}/).map(c => parseAmount(c.replace(/FCFA/i, '')));
    const mm = a => { try { return a ? toMoney(a.value, currency) : null; } catch { return null; } };
    if (apres.length >= 3) { row.frais = mm(apres[0]); row.taxe = mm(apres[1]); row.solde = mm(apres[2]); }
    if (seen.has(row.transactionId)) { seen.get(row.transactionId).doublon = true; row.doublon = true; }
    seen.set(row.transactionId, row);
    rows.push(row);
  }
  const sd = /Solde\s+Disponible\s*:?\s*([\d \u00a0\u202f.,]+)\s*FCFA/i.exec(String(text));
  const soldeDisponible = sd && parseAmount(sd[1]) ? toMoney(parseAmount(sd[1]).value, currency) : null;
  return { rows, ignored, soldeDisponible };
}

// Côté navigateur : pdf.js donne des morceaux de texte avec leur position. On les regroupe en lignes
// (même hauteur) et on les sépare par deux espaces, comme pdftotext -layout. Sans dépendance.
export function linesFromPdfItems(items, tolerance = 2) {
  const lines = [];
  for (const it of items) {
    if (!it.str || !it.str.trim()) continue;
    const y = it.transform[5], x = it.transform[4];
    let l = lines.find(l => Math.abs(l.y - y) <= tolerance);
    if (!l) lines.push(l = { y, parts: [] });
    l.parts.push({ x, s: it.str.trim() });
  }
  return lines.sort((a, b) => b.y - a.y).map(l => l.parts.sort((a, b) => a.x - b.x).map(p => p.s).join('  ')).join('\n');
}

// Fournisseur pour le vérificateur (relevé MoMo PDF ou CSV Wise/PayPal/banque) : ne connaît que l'ARGENT REÇU.
// Un débit ou un ID en double = inconnu.
// rows : tableau de lignes (parseMomoStatement), ou une fonction async (id) => ligne|null (base de données).
export function statementProvider({ rows = [], find } = {}) {
  const table = new Map(rows.map(r => [r.transactionId, r]));
  const get = find || (async id => table.get(id) || null);
  return {
    name: 'releve',
    canonical: canonicalId,                     // le vérificateur s'en sert aussi pour le registre « déjà servi »
    async lookup(ref) {
      const id = canonicalId(ref);
      if (id.length < 6) return null;
      const r = await get(id);
      if (!r || r.sens !== 'recu' || r.doublon) return null;
      return { status: 'completed', rawStatus: 'releve', amount: r.amount, completedAt: r.at, createdAt: r.at, reference: id };
    },
  };
}
