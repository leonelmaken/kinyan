// Reconnaissance et contrôle de conformité des relevés.
//
// On donne un fichier à Kinyan sans dire ce que c'est. Il :
//   1. reconnaît le modèle (relevé MTN MoMo PDF, PayPal, Wise, banque CSV…), ou répond NON_RECONNU ;
//   2. vérifie que le document tient debout (contrôles ci-dessous) : CONFORME ou DOUTEUX ;
//   3. seulement si CONFORME, ses lignes peuvent servir à dire « payé ».
//
// Le contrôle le plus fort est la CHAÎNE DES SOLDES : chaque ligne indique le solde après l'opération.
// Ajouter une fausse ligne « +50 000 » oblige à recalculer tous les soldes suivants, et l'en-tête.
// Une retouche faite à la main casse presque toujours la chaîne. Ce n'est pas une preuve absolue :
// un faussaire patient peut tout recalculer. C'est pourquoi l'import reste réservé au code gérant.
import { parseMomoStatement } from './statement.mjs';
import { parseCsvStatement, ruptureSoldesCsv } from './statement-csv.mjs';

export const STATUTS = Object.freeze({ CONFORME: 'CONFORME', DOUTEUX: 'DOUTEUX', NON_RECONNU: 'NON_RECONNU', ILLISIBLE: 'ILLISIBLE' });

const n = m => (m ? m.minor : null);
const ctl = (nom, ok, detail) => ({ nom, ok, detail });

// Les modèles connus. eprouve = testé sur de vrais documents ; sinon construit d'après la documentation.
export const PROFILS = [
  { id: 'mtn-momo-pdf', label: 'Relevé MTN Mobile Money (PDF)', kind: 'pdf', eprouve: true,
    // L'en-tête du tableau tient sur deux lignes (« ID de / Transaction ») : on cherche les débuts de colonnes.
    detect: ({ text, meta }) => (/ID de/.test(text) && /Montant/.test(text) ? 1 : 0) + (/Solde\s+Disponible/i.test(text) ? 1 : 0)
      + (/Type de/.test(text) && /Frais/.test(text) ? 1 : 0) + (meta?.producer === 'pdfmake' ? 1 : 0) },
  { id: 'paypal-csv', label: 'Export PayPal (CSV)', kind: 'csv', eprouve: false,
    detect: ({ head }) => (/transaction id|numero de transaction/.test(head) ? 1 : 0) + (/\b(gross|brut)\b/.test(head) ? 2 : 0) },
  { id: 'wise-csv', label: 'Relevé Wise (CSV)', kind: 'csv', eprouve: false,
    detect: ({ head }) => (/transferwise id/.test(head) ? 3 : 0) + (/target amount after fees/.test(head) ? 3 : 0) },
  { id: 'banque-csv', label: 'Relevé bancaire (CSV)', kind: 'csv', eprouve: false,
    detect: ({ head }) => (/\b(debit|debits)\b/.test(head) && /\b(credit|credits)\b/.test(head) ? 2 : 0) },
  { id: 'csv-generique', label: 'Relevé CSV (colonnes reconnues)', kind: 'csv', eprouve: false, detect: () => 0.5 },
];

const headOf = text => String(text).split(/\r?\n/).slice(0, 30).join(' ').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ');

// Chaîne des soldes, ligne la plus récente en premier : solde(i) = solde(i+1) + montant(i) − frais(i) − taxe(i)
export function chaineDesSoldes(rows) {
  const ruptures = [];
  for (let i = 0; i < rows.length - 1; i++) {
    const a = rows[i], b = rows[i + 1];
    if ([n(a.solde), n(b.solde), n(a.frais), n(a.taxe)].some(v => v === null)) { ruptures.push({ ligne: i + 1, raison: 'solde illisible' }); continue; }
    const signe = a.sens === 'recu' ? a.amount.minor : -a.amount.minor;
    if (a.solde.minor !== b.solde.minor + signe - a.frais.minor - a.taxe.minor) ruptures.push({ ligne: i + 1, id: a.transactionId });
  }
  return ruptures;
}

// input : { kind: 'pdf'|'csv', text, meta?: { producer, creator, modDate, eof, pages, textChars }, defaultCurrency?, offset? }
// colonnes : modèle CSV appris (avec l'aide de l'IA puis validé par le gérant). label : son nom.
export function recognizeStatement({ kind, text, meta = {}, defaultCurrency = 'XAF', offset = 60, colonnes = null, label = null }) {
  if (kind === 'pdf' && (!text || (meta.textChars ?? text.length) < 20))
    return { statut: STATUTS.ILLISIBLE, raison: "Ce PDF est une image (scan ou photo) : Kinyan ne lit pas les montants sur une image, une erreur de lecture pourrait dire « payé » à tort. Télécharge le relevé numérique depuis l'appli ou le site de ta banque.", controles: [], rows: [] };

  const head = headOf(text);
  if (kind === 'csv' && colonnes) return controleCsv({ id: 'csv-appris', label: label || 'Modèle appris (CSV)', eprouve: false }, text, { defaultCurrency, offset, colonnes });
  const candidats = PROFILS.filter(p => p.kind === kind).map(p => ({ p, score: p.detect({ text, head, meta }) })).sort((a, b) => b.score - a.score);
  const best = candidats[0];
  const seuil = best?.p.id === 'mtn-momo-pdf' ? 3 : 0.5;
  if (!best || best.score < seuil)
    return { statut: STATUTS.NON_RECONNU, raison: "Document non reconnu : ce n'est pas un modèle de relevé que Kinyan sait lire. Envoie un exemple pour qu'il soit ajouté.", controles: [], rows: [] };

  const profil = { id: best.p.id, label: best.p.label, eprouve: best.p.eprouve };
  const controles = [];
  let rows = [];

  if (profil.id === 'mtn-momo-pdf') {
    const r = parseMomoStatement(text);
    rows = r.rows;
    controles.push(ctl('Lignes lues', rows.length > 0 && r.ignored.length === 0,
      `${rows.length} opération(s)${r.ignored.length ? `, ${r.ignored.length} illisible(s)` : ''}`));
    const ruptures = chaineDesSoldes(rows);
    controles.push(ctl('Soldes cohérents ligne à ligne', ruptures.length === 0,
      ruptures.length ? `${ruptures.length} rupture(s), dès la ligne ${ruptures[0].ligne}` : 'chaque solde = solde précédent + montant − frais'));
    if (r.soldeDisponible && rows[0]?.solde)
      controles.push(ctl("Solde de l'en-tête = dernière opération", r.soldeDisponible.minor === rows[0].solde.minor,
        `${r.soldeDisponible.minor} / ${rows[0].solde.minor}`));
    let ordre = true;
    for (let i = 0; i < rows.length - 1; i++)
      if (!(BigInt(rows[i].transactionId) > BigInt(rows[i + 1].transactionId)) || rows[i].at < rows[i + 1].at) { ordre = false; break; }
    controles.push(ctl('IDs et dates dans l\'ordre', ordre, ordre ? 'chaque ID est plus récent que le suivant' : 'une ligne est hors de sa place'));
    if (meta.producer !== undefined)
      controles.push(ctl("Fichier d'origine (non réenregistré)", meta.producer === 'pdfmake' && !meta.modDate && (meta.eof ?? 1) <= 1,
        meta.producer === 'pdfmake' ? (meta.modDate || (meta.eof ?? 1) > 1 ? 'le PDF a été modifié après sa création' : 'généré par l\'appli MoMo, jamais modifié')
          : `créé par « ${meta.producer || 'inconnu'} », pas par l'appli MoMo`));
  } else return controleCsv(profil, text, { defaultCurrency, offset });
  return conclure(profil, controles, rows);
}

function controleCsv(profil, text, opts) {
  const controles = [];
  let rows = [];
  {
    const r = parseCsvStatement(text, opts);
    if (!r.ok) return { statut: STATUTS.NON_RECONNU, profil, raison: `Document non reconnu : ${r.erreur}`, controles: [], rows: [] };
    rows = r.rows;
    const total = rows.length + r.ignored.length;
    controles.push(ctl('Colonnes reconnues', true, r.format));
    controles.push(ctl('Lignes lues', rows.length > 0 && r.ignored.filter(x => x.raison === 'ligne incomplète').length <= total * 0.1,
      `${rows.length} opération(s), ${r.ignored.length} écartée(s) (en attente, annulées ou incomplètes)`));
    const ruptures = ruptureSoldesCsv(rows);
    if (ruptures !== null) controles.push(ctl('Soldes cohérents ligne à ligne', ruptures === 0,
      ruptures ? `${ruptures} rupture(s) : montants, sens ou colonnes mal lus` : 'chaque solde = solde précédent ± montant'));
    const doublons = rows.filter(x => x.doublon).length;
    controles.push(ctl('Pas d\'ID en double', doublons === 0, doublons ? `${doublons} ligne(s) partagent un ID : elles ne compteront pas` : 'chaque ID est unique'));
    if (!profil.eprouve) controles.push(ctl('Modèle éprouvé sur un vrai fichier', true, profil.id === 'csv-appris' ? 'appris avec l\'IA et validé par le gérant' : 'pas encore : construit d\'après la documentation officielle'));
  }
  return conclure(profil, controles, rows);
}

function conclure(profil, controles, rows) {

  const bloquants = controles.filter(c => !c.ok && !(c.nom === 'Pas d\'ID en double'));
  const statut = bloquants.length ? STATUTS.DOUTEUX : STATUTS.CONFORME;
  return {
    statut, profil, controles, rows: statut === STATUTS.CONFORME ? rows : [],
    raison: statut === STATUTS.CONFORME ? `${profil.label} : document conforme.`
      : `Document douteux, import refusé. Contrôle raté : ${bloquants.map(c => c.nom.toLowerCase()).join(', ')}. Télécharge un relevé neuf, sans l'ouvrir ni le réenregistrer dans un autre logiciel.`,
  };
}
