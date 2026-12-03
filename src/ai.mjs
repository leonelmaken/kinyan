// L'IA dans Kinyan : elle PROPOSE et elle ÉCOUTE, elle ne décide jamais d'un paiement.
//   - proposeColonnes : devine le rôle des colonnes d'un relevé inconnu, à partir de l'en-tête et du TYPE
//     des cellules (DATE, NOMBRE…), jamais des vraies valeurs. Kinyan teste ensuite la proposition avec
//     ses propres contrôles, et le gérant valide.
//   - idDepuisVoix : transforme ce que le caissier a dit (« deux zéro zéro un… ») en chiffres. Le caissier
//     relit l'ID à l'écran avant de vérifier : la voix ne lance jamais la vérification seule.
// ai : tout objet { run(model, input) } — le binding Cloudflare Workers AI (env.AI) ou un faux pour les tests.

export const MODELE_TEXTE = '@cf/qwen/qwen3-30b-a3b-fp8';
export const MODELE_VOIX = '@cf/openai/whisper-large-v3-turbo';
const ROLES = ['id', 'date', 'time', 'amount', 'credit', 'debit', 'currency', 'status', 'direction'];

function extraireJson(t) {
  const s = String(t ?? '').replace(/<think>[\s\S]*?<\/think>/g, '');
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch { return null; }
}

export async function proposeColonnes({ ai, entete, types, model = MODELE_TEXTE }) {
  const noms = (entete || []).map(c => String(c).trim()).filter(Boolean).slice(0, 40);
  if (noms.length < 3) return { ok: false, erreur: "En-tête introuvable : ce fichier n'a pas de ligne de titres de colonnes." };
  const prompt = [
    'Tu analyses l\'en-tête d\'un relevé de compte (banque, mobile money ou portefeuille en ligne).',
    'Pour chaque rôle, donne le nom EXACT de la colonne, recopié de la liste, ou null s\'il n\'existe pas.',
    'Rôles : id (identifiant unique de chaque opération), date, time (heure si colonne séparée), amount (montant signé, unique colonne),',
    'credit (colonne des entrées, si montants séparés), debit (colonne des sorties), currency, status, direction (entrée/sortie).',
    'Règle : soit amount, soit credit et debit. Ne prends jamais le solde (balance) comme montant.',
    'Réponds uniquement en JSON : {"label": "nom court du relevé", "colonnes": {"id": ..., "date": ..., ...}}',
    '', 'Colonnes : ' + JSON.stringify(noms),
    'Types des cellules sur 3 lignes (pas les valeurs) : ' + JSON.stringify((types || []).slice(0, 3)),
  ].join('\n');
  let sortie;
  try {
    const r = await ai.run(model, { messages: [{ role: 'user', content: prompt }], max_tokens: 400, temperature: 0 });
    sortie = r?.response ?? r?.choices?.[0]?.message?.content ?? r;
  } catch { return { ok: false, erreur: "L'IA ne répond pas pour le moment (quota du jour atteint ?). Réessaie plus tard." }; }
  const j = typeof sortie === 'object' && sortie?.colonnes ? sortie : extraireJson(sortie);
  if (!j || typeof j.colonnes !== 'object') return { ok: false, erreur: "L'IA n'a pas su proposer de modèle pour ce fichier." };

  // On ne garde que des noms qui existent vraiment dans l'en-tête : l'IA ne peut rien inventer.
  const colonnes = {};
  for (const k of ROLES) { const v = j.colonnes[k]; if (typeof v === 'string' && noms.includes(v.trim())) colonnes[k] = v.trim(); }
  if (colonnes.amount && (colonnes.credit || colonnes.debit)) delete colonnes.amount;
  if (!colonnes.id || !colonnes.date || !(colonnes.amount || colonnes.credit))
    return { ok: false, erreur: "Proposition incomplète : il faut au moins un identifiant, une date et un montant.", proposition: colonnes };
  const label = String(j.label || 'Relevé appris').replace(/[^\p{L}\p{N} ()'.-]/gu, '').slice(0, 50) || 'Relevé appris';
  return { ok: true, label, colonnes };
}

const MOTS = { zero: '0', zéro: '0', un: '1', une: '1', deux: '2', trois: '3', quatre: '4', cinq: '5', six: '6', sept: '7', huit: '8', neuf: '9',
  one: '1', two: '2', three: '3', four: '4', five: '5', six_: '6', seven: '7', eight: '8', nine: '9', oh: '0' };

// « deux zéro zéro un, quatre 2 8 5 6 8 2 » → « 20014285682 ». Lettres conservées pour les ID PayPal.
export function idDepuisVoix(texte) {
  const mots = String(texte ?? '').toLowerCase().normalize('NFC').replace(/[.,;:!?«»"'’-]/g, ' ').split(/\s+/).filter(Boolean);
  // Chaque mot devient un morceau d'ID (chiffre, lettre isolée) ou une coupure. Une lettre isolée ne compte
  // que dans une suite qui contient des chiffres : le « c » de « c'est » est ignoré, le « T » de « 5 T Y 0 » gardé.
  const t = mots.map(m => /^\d+$/.test(m) ? { v: m, d: true } : MOTS[m] !== undefined ? { v: MOTS[m], d: true }
    : /^[a-z]$/.test(m) ? { v: m.toUpperCase(), d: false } : /^[a-z0-9]+$/.test(m) && /\d/.test(m) ? { v: m.toUpperCase(), d: true } : null);
  let id = '', suite = [];
  const fin = () => { if (suite.some(x => x.d)) id += suite.map(x => x.v).join(''); suite = []; };
  for (const x of t) { if (x) suite.push(x); else fin(); }
  fin();
  return id;
}

export async function transcrire({ ai, audioBase64, model = MODELE_VOIX }) {
  const r = await ai.run(model, { audio: audioBase64, language: 'fr', task: 'transcribe' });
  return String(r?.text ?? '').trim();
}
