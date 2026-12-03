// « Vérifie avant de livrer » sur Cloudflare Workers (offre gratuite), base Cloudflare D1.
// Chaque commerçant a son ESPACE : son lien /b/<id>, ses deux codes, ses relevés, ses reçus. Rien n'est partagé.
//
//   GET  /                               démo publique + inscription d'une boutique
//   POST /api/inscription                { nom, codeGerant, codeBoutique, accepte } -> { lien }
//   GET  /b/<id>                         page de caisse de la boutique
//   POST /api/b/<id>/verifier            { reference, montant, devise, code | Authorization: Bearer kny_…, payeur? } -> { verdict, statut, raison, ... }
//   POST /api/b/<id>/releve              import d'un relevé (code gérant)
//   POST /api/b/<id>/releve/apprendre    l'IA propose les colonnes d'un relevé inconnu (code gérant)
//   POST /api/b/<id>/voix                le caissier dicte l'ID (code boutique)
//   POST /api/b/<id>/sms/activer         le gérant active le temps réel par SMS (renvoie le jeton de l'appli)
//   POST /api/b/<id>/cle                 le gérant crée (ou révoque) la clé d'API d'un site marchand : elle ne sert QU'À vérifier
//   POST /api/b/<id>/sms                 SMS transmis par le téléphone du commerçant (Authorization: Bearer <jeton>)
//   POST /api/verifier · /api/voix       démo (et mode historique d'un seul commerçant, FOURNISSEUR)
//   POST /webhooks/notchpay|camerpay     notifications (mode historique)
//   GET  /api/stats                      compteurs pour l'admin (Authorization: Bearer <STATS_TOKEN>)
//   GET  /api/sante                      surveillance
//
// Secrets : KINYAN_PEPPER (clé qui protège les codes des boutiques ; sans elle, pas d'inscription) | STATS_TOKEN |
//   mode historique : CODE_BOUTIQUE | CODE_GERANT | NOTCHPAY_* | CAMERPAY_* | CAMPAY_*
// Règles : un code n'est jamais stocké en clair (HMAC avec sel + clé secrète) ; 10 codes faux en 15 min
// bloquent l'espace 15 min ; en cas de doute, jamais « payé ».
import page from '../verifie/index.html';
import { createVerifier, memoryStore, demoProvider, notchpayProvider, campayProvider, camerpayProvider, sqlStore, webhookGuard,
  recognizeStatement, canonicalId, statementProvider, money, toDecimal, csvSignatures, proposeColonnes, transcrire, idDepuisVoix, parseSmsPaiement } from '../../src/index.mjs';

const ROLES = ['id', 'date', 'time', 'amount', 'credit', 'debit', 'currency', 'status', 'direction'];
// Plafonds quotidiens (tout le service) : l'offre gratuite Cloudflare donne 10 000 « neurons » d'IA par jour.
const PLAFOND = { ia_apprendre: 30, ia_voix: 300, inscription: 300 };
const DEVISES = new Set(['XAF', 'XOF', 'EUR', 'USD', 'CAD', 'GBP']);
const RACINE = '_racine';

// Limites de l'offre gratuite Cloudflare (déc. 2026) : servent aux jauges de l'admin.
export const LIMITES_GRATUITES = { requetesParJour: 100000, ecrituresD1ParJour: 100000, lecturesD1ParJour: 5000000, tailleBaseOctets: 500 * 1024 * 1024 };
// Durées de conservation (affichées sur /confidentialite) : à changer ici ET sur la page.
export const CONSERVATION = { releveJours: 90, recusJours: 395, webhooksJours: 90, statsJours: 400 };

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS kinyan_stats (day TEXT NOT NULL, event TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, event))`,
  // Une boutique : un nom, un sel, et les empreintes de ses deux codes (jamais les codes eux-mêmes).
  `CREATE TABLE IF NOT EXISTS kinyan_marchands (id TEXT PRIMARY KEY, nom TEXT NOT NULL, sel TEXT NOT NULL,
     h_gerant TEXT NOT NULL, h_boutique TEXT NOT NULL, cree_le TEXT NOT NULL, statut TEXT NOT NULL DEFAULT 'actif')`,
  // Lignes de relevé, par boutique : ni nom ni numéro de téléphone.
  `CREATE TABLE IF NOT EXISTS kinyan_lignes (marchand TEXT NOT NULL, transaction_id TEXT NOT NULL, at TEXT NOT NULL,
     montant TEXT NOT NULL, devise TEXT NOT NULL, sens TEXT NOT NULL, type TEXT, doublon INTEGER NOT NULL DEFAULT 0,
     importe_le TEXT NOT NULL, PRIMARY KEY (marchand, transaction_id))`,
  // Modèles de relevés appris, par boutique (un modèle appris chez l'un ne s'impose jamais chez l'autre).
  `CREATE TABLE IF NOT EXISTS kinyan_modeles (marchand TEXT NOT NULL, signature TEXT NOT NULL, label TEXT NOT NULL,
     colonnes TEXT NOT NULL, valide_le TEXT NOT NULL, PRIMARY KEY (marchand, signature))`,
  // Codes faux, par boutique et par quart d'heure : au-delà de 10, l'espace se verrouille 15 minutes.
  `CREATE TABLE IF NOT EXISTS kinyan_echecs (marchand TEXT NOT NULL, fenetre TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (marchand, fenetre))`,
];

// Colonnes ajoutées après coup (une table existante ne les a pas encore) : ajoutées une fois, erreur ignorée.
const AJOUTS = [
  "ALTER TABLE kinyan_marchands ADD COLUMN h_sms TEXT",
  "ALTER TABLE kinyan_marchands ADD COLUMN plafond_sms INTEGER NOT NULL DEFAULT 50000",
  "ALTER TABLE kinyan_lignes ADD COLUMN source TEXT NOT NULL DEFAULT 'releve'",
  // 4 derniers chiffres du numéro qui a payé (lu dans le SMS) : jamais le numéro entier.
  "ALTER TABLE kinyan_lignes ADD COLUMN payeur4 TEXT",
  // Empreinte de la clé d'API d'un site marchand (WooCommerce…).
  "ALTER TABLE kinyan_marchands ADD COLUMN h_api TEXT",
  // Dernier SMS transmis par le téléphone du commerçant : s'il se tait alors que des commandes attendent, on prévient.
  "ALTER TABLE kinyan_marchands ADD COLUMN dernier_sms TEXT",
];

let ready = null;                                  // schéma créé une fois par isolat
function setup(env) {
  const q = (t, p = []) => env.DB.prepare(t).bind(...p).all().then(r => ({ rows: r.results, meta: r.meta }));
  const store = sqlStore({ dialect: 'sqlite', query: q });
  ready ??= (async () => { await store.init(); for (const s of SCHEMA) await q(s); for (const a of AJOUTS) { try { await q(a); } catch { /* déjà là */ } } })().catch(e => { ready = null; throw e; });
  return { q, store };
}

const day = () => new Date().toISOString().slice(0, 10);
async function count(q, event) {
  try { await q('INSERT INTO kinyan_stats (day, event, n) VALUES (?1, ?2, 1) ON CONFLICT (day, event) DO UPDATE SET n = n + 1', [day(), event]); }
  catch { /* un compteur ne doit jamais bloquer une vérification */ }
}
async function plafond(q, event) {
  const n = (await q('SELECT n FROM kinyan_stats WHERE day = ?1 AND event = ?2', [day(), event])).rows[0]?.n ?? 0;
  return n >= PLAFOND[event];
}

const HEADERS = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
  'permissions-policy': 'microphone=(self), camera=(), geolocation=()',
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'content-security-policy': "default-src 'self'; style-src 'unsafe-inline'; script-src 'self' 'unsafe-inline'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" };
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { ...HEADERS, 'content-type': 'application/json; charset=utf-8' } });
const html = (status, body) => new Response(body, { status, headers: { ...HEADERS, 'content-type': 'text/html; charset=utf-8' } });
const echap = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function sameSecret(a, b) {                       // comparaison à temps constant
  const x = new TextEncoder().encode(String(a || '')), y = new TextEncoder().encode(String(b || ''));
  if (x.length !== y.length || !y.length) return false;
  let d = 0; for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}

// Empreinte d'un code : HMAC-SHA256(clé secrète du service, sel de la boutique + rôle + code).
// Sans la clé (secret Cloudflare), une copie de la base ne permet pas de deviner les codes.
async function empreinte(pepper, sel, role, code) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(pepper), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(`${sel}:${role}:${code}`));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}
const aleatoire = (n, alphabet = 'abcdefghjkmnpqrstuvwxyz23456789') => {
  const b = crypto.getRandomValues(new Uint8Array(n));
  return [...b].map(x => alphabet[x % alphabet.length]).join('');
};

// Anti-rafale, par isolat et par clé (adresse IP + action).
const hits = new Map();
function tooMany(key, max = 30) {
  const t = Date.now(), l = (hits.get(key) || []).filter(x => t - x < 60_000);
  l.push(t); hits.set(key, l);
  if (hits.size > 5000) hits.clear();
  return l.length > max;
}
const ipOf = r => r.headers.get('cf-connecting-ip') || 'x';
async function lireJson(request, max = 2_500_000) {
  const len = Number(request.headers.get('content-length') || 0);
  if (len > max) return { trop: true };
  const t = await request.text();
  if (t.length > max) return { trop: true };
  try { const v = JSON.parse(t); return v && typeof v === 'object' && !Array.isArray(v) ? { v } : { mauvais: true }; } catch { return { mauvais: true }; }
}

async function purger(env) {
  const { q } = setup(env);
  await ready;
  const avant = j => `-${j} days`;
  await q("DELETE FROM kinyan_lignes WHERE at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?1)", [avant(CONSERVATION.releveJours)]);
  await q("DELETE FROM kinyan_receipts WHERE claimed_at < datetime('now', ?1)", [avant(CONSERVATION.recusJours)]);
  await q("DELETE FROM kinyan_notes WHERE updated_at < datetime('now', ?1)", [avant(CONSERVATION.recusJours)]);
  await q("DELETE FROM kinyan_webhooks WHERE received_at < datetime('now', ?1)", [avant(CONSERVATION.webhooksJours)]);
  await q("DELETE FROM kinyan_stats WHERE day < date('now', ?1)", [avant(CONSERVATION.statsJours)]);
  await q("DELETE FROM kinyan_echecs WHERE fenetre < ?1", [new Date(Date.now() - 86400_000).toISOString()]);
  await q('DROP TABLE IF EXISTS kinyan_releve');               // ancienne table d'avant les espaces
  await q('DROP TABLE IF EXISTS kinyan_profils');
}

// ---------- Espaces ----------
// Un espace = la racine (démo, ou mode historique piloté par FOURNISSEUR) ou une boutique inscrite.
function espaceRacine(env) {
  const mode = String(env.FOURNISSEUR || 'demo').toLowerCase();
  return { id: RACINE, nom: null, mode, base: '/api', prefixe: '',
    code: async (role, c) => mode === 'demo' && role === 'boutique' ? true
      : sameSecret(c, role === 'gerant' ? env.CODE_GERANT : env.CODE_BOUTIQUE) };
}
async function espaceBoutique(env, q, id) {
  if (!/^[a-z2-9]{10}$/.test(id)) return null;
  const m = (await q("SELECT * FROM kinyan_marchands WHERE id = ?1 AND statut = 'actif'", [id])).rows[0];
  if (!m || !env.KINYAN_PEPPER) return null;
  return { id, nom: m.nom, mode: 'releve', base: `/api/b/${id}`, prefixe: `${id}:`, sel: m.sel, hSms: m.h_sms || null, hApi: m.h_api || null, dernierSms: m.dernier_sms || null, plafondSms: Number(m.plafond_sms ?? 50000),
    code: async (role, c) => sameSecret(await empreinte(env.KINYAN_PEPPER, m.sel, role, String(c || '')), role === 'gerant' ? m.h_gerant : m.h_boutique) };
}
const fenetre = () => { const d = new Date(); d.setUTCMinutes(Math.floor(d.getUTCMinutes() / 15) * 15, 0, 0); return d.toISOString(); };
// Codes faux, sur 15 minutes : 10 depuis une même connexion bloquent CETTE connexion (un inconnu ne peut pas
// bloquer la caisse) ; 200 au total, venues de partout, bloquent l'espace entier (attaque répartie).
// La connexion n'est gardée que sous forme d'empreinte, 24 heures.
const SEUIL_IP = 10, SEUIL_ESPACE = 200;
async function cleIp(env, request) {
  const k = await empreinte(env.KINYAN_PEPPER || 'kinyan', 'ip', day(), ipOf(request));
  return 'ip:' + k.slice(0, 16);
}
async function verrouille(q, env, request, esp) {
  if (esp.id === RACINE) return false;
  const f = fenetre(), ip = await cleIp(env, request);
  const r = (await q('SELECT marchand, n FROM kinyan_echecs WHERE fenetre = ?1 AND marchand IN (?2, ?3)', [f, esp.id, esp.id + '|' + ip])).rows;
  const total = r.find(x => x.marchand === esp.id)?.n ?? 0, parIp = r.find(x => x.marchand !== esp.id)?.n ?? 0;
  return parIp >= SEUIL_IP || total >= SEUIL_ESPACE;
}
async function echec(q, env, request, esp) {
  await count(q, 'code_refuse');
  if (esp.id === RACINE) return;
  const f = fenetre(), ip = await cleIp(env, request);
  for (const m of [esp.id, esp.id + '|' + ip])
    await q('INSERT INTO kinyan_echecs (marchand, fenetre, n) VALUES (?1, ?2, 1) ON CONFLICT (marchand, fenetre) DO UPDATE SET n = n + 1', [m, f]);
}
// Vérifie le code d'un rôle ; renvoie une réponse d'erreur, ou null si c'est bon.
async function exiger(q, env, request, esp, role, code, enVerdict = false) {
  const err = (s, m) => json(s, enVerdict ? { verdict: 'NE_PAS_LIVRER', raison: m } : { erreur: m });
  if (await verrouille(q, env, request, esp)) return err(423, 'Trop de codes faux : accès bloqué 15 minutes.');
  if (!(await esp.code(role, code))) { await echec(q, env, request, esp); return err(401, role === 'gerant' ? 'Code gérant incorrect.' : 'Code boutique incorrect.'); }
  return null;
}

// Clé d'API d'un site marchand : ne sert qu'à /verifier. Une clé fausse compte comme un code faux.
async function exigerCle(q, env, request, esp, cle) {
  const err = (s, m) => json(s, { verdict: 'NE_PAS_LIVRER', statut: 'CLE_REFUSEE', raison: m });
  if (await verrouille(q, env, request, esp)) return err(423, 'Trop de clés fausses : accès bloqué 15 minutes.');
  if (!esp.hApi || !sameSecret(await empreinte(env.KINYAN_PEPPER, esp.sel, 'api', cle), esp.hApi)) { await echec(q, env, request, esp); return err(401, "Clé d'API incorrecte ou révoquée."); }
  return null;
}

// Registre « déjà servi » et notes, séparés par boutique (préfixe de clé).
function storeDe(store, esp) {
  if (!esp.prefixe) return store;
  const p = k => esp.prefixe + k;
  return { init: () => store.init(), get: k => store.get(p(k)), claim: (k, i) => store.claim(p(k), i),
    getNote: k => store.getNote(p(k)), setNote: (k, n) => store.setNote(p(k), n), firstSeen: k => store.firstSeen(p(k)) };
}
function provider(env, q, esp) {
  if (esp.mode === 'releve') return statementProvider({ find: async id => {
    const r = (await q('SELECT * FROM kinyan_lignes WHERE marchand = ?1 AND transaction_id = ?2', [esp.id, id])).rows[0];
    return r ? { transactionId: r.transaction_id, at: r.at, sens: r.sens, doublon: !!r.doublon, amount: money(r.montant, r.devise) } : null;
  } });
  if (esp.mode === 'notchpay') return notchpayProvider({ publicKey: env.NOTCHPAY_PUBLIC_KEY, webhookSecret: env.NOTCHPAY_WEBHOOK_SECRET });
  if (esp.mode === 'campay') return campayProvider({ baseUrl: env.CAMPAY_URL || 'https://demo.campay.net', username: env.CAMPAY_USERNAME, password: env.CAMPAY_PASSWORD });
  if (esp.mode === 'camerpay') return camerpayProvider({ token: env.CAMERPAY_TOKEN, webhookSecret: env.CAMERPAY_WEBHOOK_SECRET });
  return demoProvider();
}
const devise = d => (DEVISES.has(String(d || '').toUpperCase()) ? String(d).toUpperCase() : 'XAF');

// ---------- Actions ----------
async function verifier(request, env, q, store, esp) {
  // Limite de débit : une caisse, par connexion (30 par minute). Un site marchand (clé d'API), par boutique (300 par
  // minute) : sinon toutes les boutiques d'un même hébergeur mutualisé, qui partagent une adresse IP, se bloqueraient.
  const parCle = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').startsWith('kny_');
  // Une clé fausse est freinée par le verrou des codes faux (10 par connexion en 15 min) ; la limite par boutique
  // ne compte que les appels déjà authentifiés, pour qu'un inconnu ne puisse pas épuiser celle d'une boutique.
  const limite429 = () => json(429, { verdict: 'ATTENDRE', raison: 'Trop de vérifications. Patiente une minute.' });
  if (!parCle && tooMany('v-' + ipOf(request))) return limite429();
  if (esp.id === RACINE && esp.mode !== 'demo' && !env.CODE_BOUTIQUE) return json(503, { verdict: 'ATTENDRE', raison: 'Outil pas encore configuré (code boutique manquant).' });
  const { v: b, trop, mauvais } = await lireJson(request, 20_000);
  if (trop || mauvais) return json(400, { verdict: 'NE_PAS_LIVRER', raison: 'Demande illisible.' });
  const cle = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const refus = cle.startsWith('kny_') ? await exigerCle(q, env, request, esp, cle) : await exiger(q, env, request, esp, 'boutique', b.code, true);
  if (refus) return refus;
  if (parCle && tooMany('vk-' + esp.id, 300)) return limite429();
  if (esp.mode === 'releve' && esp.id !== RACINE) {
    const l = (await q('SELECT montant, sens, doublon, source, payeur4 FROM kinyan_lignes WHERE marchand = ?1 AND transaction_id = ?2', [esp.id, canonicalId(b.reference)])).rows[0];
    // Le client dit avec quel numéro il a payé : s'il ne correspond pas au SMS, ce n'est pas son paiement
    // (ID deviné ou volé). On refuse SANS consommer l'ID : le vrai payeur peut encore l'utiliser.
    const payeur = String(b.payeur ?? '').replace(/\D/g, '').slice(-4);
    if (l && l.payeur4 && payeur && payeur !== l.payeur4) {
      await count(q, 'verif_payeur_different');
      return json(200, { verdict: 'NE_PAS_LIVRER', statut: 'PAYEUR_DIFFERENT', raison: "Le numéro du payeur ne correspond pas à ce paiement. Ne livre pas : demande au client l'ID de SON paiement." });
    }
    // Paiement connu seulement par SMS (pas encore par le relevé) : « payé » seulement sous le plafond du commerçant.
    if (devise(b.devise) === 'XAF' && l && l.source === 'sms' && l.sens === 'recu' && !l.doublon && Number(l.montant) > esp.plafondSms) {
      await count(q, 'verif_ATTENDRE');
      return json(200, { verdict: 'ATTENDRE', statut: 'SMS_SEUL', raison: `Paiement vu par SMS seulement. Au-dessus de ${esp.plafondSms} FCFA, un SMS peut être imité : importe ton relevé pour confirmer, puis vérifie à nouveau.` });
    }
  }
  // La démo n'enregistre rien : un visiteur ne peut pas « consommer » DEMO-OK-5000 pour les suivants.
  const registre = esp.mode === 'demo' ? memoryStore() : storeDe(store, esp);
  const v = createVerifier({ provider: provider(env, q, esp), store: registre, maxAgeHours: Number(env.AGE_MAX_HEURES || 72) });
  const r = await v.check({ reference: String(b.reference ?? '').slice(0, 80), expectedAmount: String(b.montant ?? '').replace(/\s/g, '').replace(',', '.'),
    currency: devise(b.devise), cashier: String(b.caisse ?? '').slice(0, 40) || null });
  if (esp.mode === 'releve' && r.statut === 'INCONNU') {
    const row = (await q('SELECT sens, doublon FROM kinyan_lignes WHERE marchand = ?1 AND transaction_id = ?2', [esp.id, canonicalId(b.reference)])).rows[0];
    if (row) Object.assign(r, { statut: row.doublon ? 'DOUBLON' : 'ENVOYE', raison: row.doublon
      ? 'Cet ID apparaît plusieurs fois avec des montants différents dans tes relevés. Ne livre pas, vérifie dans ton appli.'
      : "Cet ID est un argent SORTI de ton compte (achat, retrait, transfert), pas un paiement reçu. Ne livre pas." });
    else {
      const last = (await q('SELECT MAX(importe_le) AS t FROM kinyan_lignes WHERE marchand = ?1', [esp.id])).rows[0]?.t;
      const h = last ? new Date(last).toLocaleString('fr-FR', { timeZone: 'Africa/Douala', dateStyle: 'short', timeStyle: 'short' }) : null;
      Object.assign(r, { verdict: 'ATTENDRE', statut: 'PAS_DANS_LE_RELEVE', raison: h
        ? `Cet ID n'est pas dans le dernier relevé importé (${h}). Ne livre pas encore : télécharge un relevé à jour et importe-le.`
        : 'Aucun relevé importé pour le moment. Le gérant doit importer un relevé.' });
    }
  }
  // En attente avec le temps réel actif : on dit quand le téléphone a transmis son dernier SMS.
  // Un site marchand s'en sert pour prévenir si le téléphone est éteint alors que des commandes attendent.
  if (r.verdict === 'ATTENDRE' && esp.hSms) r.dernierSms = esp.dernierSms;
  await count(q, `verif_${r.verdict}`);
  return json(200, r);
}

async function importer(request, env, q, esp) {
  if (esp.mode !== 'releve') return json(404, { erreur: 'mode relevé non actif' });
  if (tooMany('r-' + ipOf(request), 10)) return json(429, { erreur: 'Trop d\'essais. Patiente une minute.' });
  if (esp.id === RACINE && !env.CODE_GERANT) return json(503, { erreur: 'Code gérant pas encore configuré.' });
  const { v: b, trop, mauvais } = await lireJson(request);
  if (trop) return json(413, { erreur: 'Relevé trop long : prends une période plus courte.' });
  if (mauvais) return json(400, { erreur: 'Demande illisible.' });
  const refus = await exiger(q, env, request, esp, 'gerant', b.code);
  if (refus) return refus;
  const texte = String(b.texte ?? '');
  // Kinyan reconnaît seul le modèle, puis contrôle le document. Seul un document CONFORME est enregistré.
  const m = b.meta && typeof b.meta === 'object' ? b.meta : {};
  const meta = { producer: String(m.producer ?? '').slice(0, 100), creator: String(m.creator ?? '').slice(0, 100), modDate: m.modDate ? String(m.modDate).slice(0, 40) : null,
    eof: Number(m.eof) || 1, pages: Number(m.pages) || 0, textChars: Number(m.textChars) || texte.length };
  let colonnes = null, label = null, signature = null;
  if (b.format === 'csv') {
    const sigs = csvSignatures(texte);
    if (b.colonnes && typeof b.colonnes === 'object' && !Array.isArray(b.colonnes)) {
      colonnes = Object.fromEntries(Object.entries(b.colonnes).filter(([k, v]) => ROLES.includes(k) && typeof v === 'string' && v.length <= 80));
      label = String(b.label ?? 'Relevé appris').replace(/[<>]/g, '').slice(0, 50);
      const idNorm = colonnes.id ? colonnes.id.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() : '';
      signature = sigs.find(x => x.split('|').includes(idNorm)) || null;
    } else if (sigs.length) {
      const marks = sigs.slice(0, 30).map((_, i) => `?${i + 2}`).join(',');
      const p = (await q(`SELECT * FROM kinyan_modeles WHERE marchand = ?1 AND signature IN (${marks}) LIMIT 1`, [esp.id, ...sigs.slice(0, 30)])).rows[0];
      if (p) { colonnes = JSON.parse(p.colonnes); label = p.label; }
    }
  }
  const rec = recognizeStatement({ kind: b.format === 'csv' ? 'csv' : 'pdf', text: texte, meta, colonnes, label, defaultCurrency: devise(b.devise), offset: 60 });
  const controles = rec.controles.map(({ nom, ok, detail }) => ({ nom, ok, detail }));
  if (rec.statut !== 'CONFORME') { await count(q, 'releve_refuse'); return json(422, { statut: rec.statut, profil: rec.profil?.label, erreur: rec.raison, controles }); }
  const rows = rec.rows, now = new Date().toISOString();
  if (b.valider === true && colonnes && signature)
    await q('INSERT INTO kinyan_modeles (marchand, signature, label, colonnes, valide_le) VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT (marchand, signature) DO UPDATE SET label = excluded.label, colonnes = excluded.colonnes, valide_le = excluded.valide_le',
      [esp.id, signature, label, JSON.stringify(colonnes), now]);
  const limite = new Date(Date.now() - CONSERVATION.releveJours * 86400_000).toISOString();
  const ins = env.DB.prepare(`INSERT INTO kinyan_lignes (marchand, transaction_id, at, montant, devise, sens, type, doublon, importe_le)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
    ON CONFLICT (marchand, transaction_id) DO UPDATE SET importe_le = excluded.importe_le, source = 'releve',
      doublon = CASE WHEN kinyan_lignes.montant <> excluded.montant OR kinyan_lignes.devise <> excluded.devise OR kinyan_lignes.sens <> excluded.sens
        THEN 1 ELSE kinyan_lignes.doublon | excluded.doublon END`);
  const aGarder = rows.filter(r => r.at >= limite).slice(0, 5000);
  const res = aGarder.length ? await env.DB.batch(aGarder.map(r => ins.bind(esp.id, r.transactionId, r.at, toDecimal(r.amount), r.amount.currency, r.sens, r.type, r.doublon ? 1 : 0, now))) : [];
  await count(q, 'releve_importe');
  const dates = rows.map(r => r.at).sort();
  return json(200, { statut: rec.statut, profil: rec.profil.label, controles, lignes: rows.length, recus: rows.filter(r => r.sens === 'recu').length,
    ecritures: res.reduce((n, x) => n + (x.meta?.changes || 0), 0), du: dates[0], au: dates.at(-1) });
}

async function apprendre(request, env, q, esp) {
  if (esp.mode !== 'releve') return json(404, { erreur: 'mode relevé non actif' });
  if (!env.AI) return json(503, { erreur: 'IA non branchée.' });
  if (tooMany('ia-' + ipOf(request), 5)) return json(429, { erreur: 'Trop d\'essais. Patiente une minute.' });
  const { v: b, trop, mauvais } = await lireJson(request, 20_000);
  if (trop || mauvais) return json(400, { erreur: 'Demande illisible.' });
  const refus = await exiger(q, env, request, esp, 'gerant', b.code);
  if (refus) return refus;
  if (await plafond(q, 'ia_apprendre')) return json(429, { erreur: "L'IA a assez travaillé aujourd'hui. Réessaie demain." });
  const entete = Array.isArray(b.entete) ? b.entete.map(x => String(x).slice(0, 60)).slice(0, 40) : [];
  const types = Array.isArray(b.types) ? b.types.slice(0, 3).map(r => (Array.isArray(r) ? r : []).map(x => String(x).slice(0, 16)).slice(0, 40)) : [];
  await count(q, 'ia_apprendre');
  const p = await proposeColonnes({ ai: env.AI, entete, types });
  delete p.detail;                                  // les messages d'erreur internes ne sortent pas
  return json(p.ok ? 200 : 422, p);
}

async function voix(request, env, q, esp) {
  if (!env.AI) return json(503, { erreur: 'IA non branchée.' });
  if (tooMany('voix-' + ipOf(request), 10)) return json(429, { erreur: 'Trop d\'essais. Patiente une minute.' });
  const { v: b, trop, mauvais } = await lireJson(request, 1_600_000);
  if (trop) return json(413, { erreur: 'Enregistrement trop long (10 secondes maximum).' });
  if (mauvais) return json(400, { erreur: 'Demande illisible.' });
  const refus = await exiger(q, env, request, esp, 'boutique', b.code);
  if (refus) return refus;
  const audio = String(b.audio ?? '');
  if (!audio || !/^[A-Za-z0-9+/=]+$/.test(audio)) return json(400, { erreur: 'Enregistrement vide.' });
  if (await plafond(q, 'ia_voix')) return json(429, { erreur: 'La voix est en pause jusqu\'à demain. Tape l\'ID.' });
  await count(q, 'ia_voix');
  try { const texte = (await transcrire({ ai: env.AI, audioBase64: audio })).slice(0, 300); return json(200, { texte, id: idDepuisVoix(texte).slice(0, 40) }); }
  catch { return json(502, { erreur: "Je n'ai pas compris. Répète plus près du téléphone, ou tape l'ID." }); }
}

// ---------- Temps réel par SMS ----------
// Le gérant active le service : Kinyan crée un jeton pour l'appli Android « SMS to URL Forwarder » (libre, MIT).
async function activerSms(request, env, q, esp) {
  if (esp.id === RACINE) return json(404, { erreur: 'introuvable' });
  if (tooMany('sa-' + ipOf(request), 5)) return json(429, { erreur: 'Trop d\'essais. Patiente une minute.' });
  const { v: b, trop, mauvais } = await lireJson(request, 5_000);
  if (trop || mauvais) return json(400, { erreur: 'Demande illisible.' });
  const refus = await exiger(q, env, request, esp, 'gerant', b.code);
  if (refus) return refus;
  const plafond = Math.max(0, Math.min(5_000_000, Math.floor(Number(String(b.plafond ?? 50000).replace(/\s/g, '')) || 0)));
  const jeton = aleatoire(40, 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789');
  await q('UPDATE kinyan_marchands SET h_sms = ?1, plafond_sms = ?2 WHERE id = ?3', [await empreinte(env.KINYAN_PEPPER, esp.sel, 'sms', jeton), plafond, esp.id]);
  await count(q, 'sms_active');
  const url = new URL(request.url);
  return json(200, { plafond, url: `${url.origin}/api/b/${esp.id}/sms`, entetes: { Authorization: `Bearer ${jeton}` },
    modele: '{"from":"%from%","text":"%text%","receivedStamp":"%receivedStamp%"}' });
}

async function recevoirSms(request, env, q, esp) {
  if (esp.id === RACINE || !esp.hSms) return json(404, { erreur: 'SMS non activé pour cette boutique.' });
  if (tooMany('sms-' + esp.id, 60)) return json(429, { erreur: 'Trop de SMS.' });
  const jeton = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!jeton || !sameSecret(await empreinte(env.KINYAN_PEPPER, esp.sel, 'sms', jeton), esp.hSms)) { await count(q, 'sms_refuse'); return json(401, { erreur: 'Jeton incorrect.' }); }
  await q('UPDATE kinyan_marchands SET dernier_sms = ?1 WHERE id = ?2', [new Date().toISOString(), esp.id]);   // le téléphone est vivant
  const { v: b, trop, mauvais } = await lireJson(request, 10_000);
  if (trop || mauvais) return json(400, { erreur: 'Demande illisible.' });
  const p = parseSmsPaiement({ from: b.from, text: b.text, receivedStamp: b.receivedStamp });
  if (!p.ok) { await count(q, 'sms_ignore'); return json(202, { pris: false, raison: p.raison }); }   // 2xx : l'appli ne renvoie pas
  // Le SMS est enregistré comme une ligne de relevé « source sms ». S'il contredit une ligne déjà connue : doublon.
  await q(`INSERT INTO kinyan_lignes (marchand, transaction_id, at, montant, devise, sens, type, doublon, importe_le, source, payeur4)
    VALUES (?1, ?2, ?3, ?4, 'XAF', ?5, ?6, 0, ?7, 'sms', ?8)
    ON CONFLICT (marchand, transaction_id) DO UPDATE SET payeur4 = COALESCE(kinyan_lignes.payeur4, excluded.payeur4),
      doublon = CASE WHEN kinyan_lignes.montant <> excluded.montant OR kinyan_lignes.sens <> excluded.sens THEN 1 ELSE kinyan_lignes.doublon END`,
    [esp.id, p.transactionId, p.at, toDecimal(p.amount), p.sens, `SMS ${p.operateur}`, new Date().toISOString(), p.payeur4 || null]);
  await count(q, 'sms_recu');
  return json(200, { pris: true, sens: p.sens, montant: toDecimal(p.amount), id: p.transactionId });
}

// Clé d'API : créée par le gérant pour un site marchand. En recréer une révoque l'ancienne.
async function creerCle(request, env, q, esp) {
  if (esp.id === RACINE) return json(404, { erreur: 'introuvable' });
  if (tooMany('cle-' + ipOf(request), 5)) return json(429, { erreur: 'Trop d\'essais. Patiente une minute.' });
  const { v: b, trop, mauvais } = await lireJson(request, 5_000);
  if (trop || mauvais) return json(400, { erreur: 'Demande illisible.' });
  const refus = await exiger(q, env, request, esp, 'gerant', b.code);
  if (refus) return refus;
  if (b.revoquer === true) { await q('UPDATE kinyan_marchands SET h_api = NULL WHERE id = ?1', [esp.id]); await count(q, 'cle_revoquee'); return json(200, { revoquee: true }); }
  const cle = 'kny_' + aleatoire(40, 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789');
  await q('UPDATE kinyan_marchands SET h_api = ?1 WHERE id = ?2', [await empreinte(env.KINYAN_PEPPER, esp.sel, 'api', cle), esp.id]);
  await count(q, 'cle_creee');
  return json(200, { cle });
}

// Inscription d'une boutique : aucun e-mail, aucun téléphone. Le lien et les codes sont les seules clés.
async function inscrire(request, env, q) {
  if (!env.KINYAN_PEPPER) return json(503, { erreur: 'Inscriptions pas encore ouvertes.' });
  if (tooMany('insc-' + ipOf(request), 3)) return json(429, { erreur: 'Trop d\'inscriptions depuis cette connexion. Patiente une minute.' });
  const { v: b, trop, mauvais } = await lireJson(request, 5_000);
  if (trop || mauvais) return json(400, { erreur: 'Demande illisible.' });
  const nom = String(b.nom ?? '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 60);
  const g = String(b.codeGerant ?? ''), c = String(b.codeBoutique ?? '');
  if (b.accepte !== true) return json(400, { erreur: "Il faut accepter les conditions d'utilisation." });
  if (nom.length < 2) return json(400, { erreur: 'Donne le nom de ta boutique.' });
  if (g.length < 10 || g.length > 100 || !/[a-zA-Z]/.test(g) || !/\d/.test(g)) return json(400, { erreur: 'Code gérant : au moins 10 caractères, avec des lettres et des chiffres.' });
  if (c.length < 6 || c.length > 40) return json(400, { erreur: 'Code boutique : au moins 6 caractères.' });
  if (g === c) return json(400, { erreur: 'Les deux codes doivent être différents : le caissier ne doit pas pouvoir importer de relevé.' });
  if (/^(\d)\1+$/.test(c) || /^(012345|123456|234567|654321)/.test(c)) return json(400, { erreur: 'Code boutique trop facile à deviner.' });
  if (await plafond(q, 'inscription')) return json(429, { erreur: "Trop d'inscriptions aujourd'hui. Réessaie demain." });
  const id = aleatoire(10), sel = aleatoire(16, 'abcdefghijklmnopqrstuvwxyz0123456789');
  await q('INSERT INTO kinyan_marchands (id, nom, sel, h_gerant, h_boutique, cree_le) VALUES (?1, ?2, ?3, ?4, ?5, ?6)',
    [id, nom, sel, await empreinte(env.KINYAN_PEPPER, sel, 'gerant', g), await empreinte(env.KINYAN_PEPPER, sel, 'boutique', c), new Date().toISOString()]);
  await count(q, 'inscription');
  return json(201, { id, lien: `/b/${id}`, nom });
}

function pageDe(esp, env) {
  return page.replaceAll('__MODE__', esp.mode).replaceAll('__BASE__', esp.base)
    .replaceAll('__NOM__', esp.nom ? echap(esp.nom) : '').replaceAll('__INSCRIPTION__', esp.id === RACINE && env.KINYAN_PEPPER ? 'oui' : 'non');
}

export default {
  // Chaque nuit : on efface ce qui a dépassé sa durée de conservation.
  async scheduled(_event, env, ctx) { ctx.waitUntil(purger(env)); },

  async fetch(request, env) {
    const url = new URL(request.url);
    const { q, store } = setup(env);
    try { await ready; } catch { return json(503, { verdict: 'ATTENDRE', raison: 'Base indisponible. Ne livre pas encore, réessaie dans une minute.' }); }
    const racine = espaceRacine(env);

    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) { await count(q, 'page_vue'); return html(200, pageDe(racine, env)); }
    if (request.method === 'GET' && url.pathname === '/api/sante') return json(200, { ok: true, mode: racine.mode });

    // Espace d'une boutique
    const b = /^\/(?:api\/)?b\/([^/]+)(\/.*)?$/.exec(url.pathname);
    if (b) {
      const esp = await espaceBoutique(env, q, b[1]);
      if (!esp) return url.pathname.startsWith('/api/') ? json(404, { erreur: 'Boutique introuvable.' }) : html(404, '<!doctype html><meta charset="utf-8"><title>Introuvable</title><p style="font-family:system-ui;padding:24px">Cette boutique n\'existe pas. Vérifie le lien. <a href="/">Accueil Kinyan</a></p>');
      const api = url.pathname.startsWith('/api/'), action = b[2] || '/';
      if (!api && request.method === 'GET' && action === '/') { await count(q, 'page_boutique'); return html(200, pageDe(esp, env)); }
      if (api && request.method === 'POST') {
        if (action === '/verifier') return verifier(request, env, q, store, esp);
        if (action === '/releve') return importer(request, env, q, esp);
        if (action === '/releve/apprendre') return apprendre(request, env, q, esp);
        if (action === '/voix') return voix(request, env, q, esp);
        if (action === '/sms') return recevoirSms(request, env, q, esp);
        if (action === '/sms/activer') return activerSms(request, env, q, esp);
        if (action === '/cle') return creerCle(request, env, q, esp);
      }
      return json(404, { erreur: 'introuvable' });
    }

    if (request.method === 'POST') {
      if (url.pathname === '/api/inscription') return inscrire(request, env, q);
      if (url.pathname === '/api/verifier') return verifier(request, env, q, store, racine);
      if (url.pathname === '/api/releve') return importer(request, env, q, racine);
      if (url.pathname === '/api/releve/apprendre') return apprendre(request, env, q, racine);
      if (url.pathname === '/api/voix') return voix(request, env, q, racine);
      const hook = /^\/webhooks\/(notchpay|camerpay)$/.exec(url.pathname);
      if (hook) {
        if (racine.mode !== hook[1]) return json(404, { erreur: 'fournisseur non actif' });
        const p = provider(env, q, racine), raw = await request.text(), guard = webhookGuard({ store });
        if (raw.length > 100_000) return json(413, { recu: false });
        let v;
        if (hook[1] === 'camerpay') {
          let fields; try { fields = Object.fromEntries(new URLSearchParams(raw)); if (!fields.uuid) fields = JSON.parse(raw); } catch { fields = {}; }
          v = await guard.accept({ provider: p, fields, signature: request.headers.get('x-camerpay-signature') });
        } else v = await guard.accept({ provider: p, rawBody: raw, signature: request.headers.get('x-notch-signature') });
        await count(q, v.ok ? 'webhook_ok' : v.http === 200 ? 'webhook_rejoue' : 'webhook_refuse');
        return json(v.http, { recu: v.ok, raison: v.raison });
      }
    }

    if (request.method === 'GET' && url.pathname === '/api/stats') {
      if (!env.STATS_TOKEN || !sameSecret((request.headers.get('authorization') || '').replace(/^Bearer\s+/i, ''), env.STATS_TOKEN)) return json(401, { erreur: 'non autorisé' });
      const since = new Date(Date.now() - 29 * 86400_000).toISOString().slice(0, 10);
      const rows = (await q('SELECT day, event, n FROM kinyan_stats WHERE day >= ?1 ORDER BY day', [since])).rows;
      const r = await q('SELECT COUNT(*) AS n FROM kinyan_receipts');
      const boutiques = (await q("SELECT COUNT(*) AS n FROM kinyan_marchands WHERE statut = 'actif'")).rows[0]?.n ?? 0;
      const today = rows.filter(x => x.day === day()).reduce((s, x) => s + x.n, 0);
      return json(200, { mode: racine.mode, jours: rows, aujourdhui: today, recusEnregistres: r.rows[0]?.n ?? 0, boutiques,
        tailleBaseOctets: r.meta?.size_after ?? null, limites: LIMITES_GRATUITES, genereLe: new Date().toISOString() });
    }

    return json(404, { erreur: 'introuvable' });
  },
};
