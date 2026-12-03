// v0.10 : IA (proposition de modèle de relevé, voix). L'IA est simulée : on teste ce que Kinyan fait de sa réponse.
import test from 'node:test';
import assert from 'node:assert/strict';
import { proposeColonnes, idDepuisVoix, csvApercuAnonyme, recognizeStatement } from '../src/index.mjs';

const CSV = `Banque Fictive SA
Date compta;Date valeur;Libellé opération;Réf. opération;Sorties;Entrées;Solde
01/12/2026;01/12/2026;VERSEMENT CLIENT TEST;OP2026120101;;150 000;1 150 000
02/12/2026;02/12/2026;FRAIS TENUE;OP2026120202;2 500;;1 147 500
`;
const fauxAI = reponse => ({ run: async () => ({ response: typeof reponse === 'string' ? reponse : JSON.stringify(reponse) }) });

test('aperçu envoyé à l\'IA : en-tête et types, aucune valeur', () => {
  const a = csvApercuAnonyme(CSV);
  assert.deepEqual(a.entete, ['Date compta', 'Date valeur', 'Libellé opération', 'Réf. opération', 'Sorties', 'Entrées', 'Solde']);
  assert.deepEqual(a.types[0], ['DATE', 'DATE', 'TEXTE', 'IDENTIFIANT', 'VIDE', 'NOMBRE', 'NOMBRE']);
  assert.ok(!JSON.stringify(a).includes('CLIENT'));
  assert.ok(!JSON.stringify(a).includes('150'));
});

test('ce fichier est inconnu sans aide, puis lu avec le modèle proposé', async () => {
  assert.equal(recognizeStatement({ kind: 'csv', text: CSV }).statut, 'NON_RECONNU');
  const a = csvApercuAnonyme(CSV);
  const p = await proposeColonnes({ ai: fauxAI('<think>…</think> Voici : {"label":"Banque Fictive","colonnes":{"id":"Réf. opération","date":"Date compta","credit":"Entrées","debit":"Sorties","amount":"Solde"}}'), ...a });
  assert.equal(p.ok, true);
  assert.equal(p.colonnes.amount, undefined);          // le solde n'est jamais pris comme montant quand crédit/débit existent
  const r = recognizeStatement({ kind: 'csv', text: CSV, colonnes: p.colonnes, label: p.label });
  assert.equal(r.statut, 'CONFORME', JSON.stringify(r.controles));
  const v = r.rows.find(x => x.transactionId === 'OP2026120101');
  assert.equal(v.sens, 'recu'); assert.equal(v.amount.minor, 150000n);
});

test('accents ou casse différents : le nom exact de l\'en-tête est rendu', async () => {
  const a = csvApercuAnonyme(CSV);
  const p = await proposeColonnes({ ai: fauxAI({ label: 'x', colonnes: { id: 'REF. OPERATION', date: 'date compta', credit: 'Entre\u0301es' } }), ...a });
  assert.equal(p.ok, true);
  assert.deepEqual(p.colonnes, { id: 'Réf. opération', date: 'Date compta', credit: 'Entrées' });
});

test('l\'IA ne peut pas inventer de colonne ni rendre un modèle incomplet', async () => {
  const a = csvApercuAnonyme(CSV);
  const p = await proposeColonnes({ ai: fauxAI({ label: 'x', colonnes: { id: 'Numéro magique', date: 'Date compta', credit: 'Entrées' } }), ...a });
  assert.equal(p.ok, false);
  const q = await proposeColonnes({ ai: { run: async () => { throw new Error('quota'); } }, ...a });
  assert.equal(q.ok, false);
  const r = await proposeColonnes({ ai: fauxAI('je ne sais pas'), ...a });
  assert.equal(r.ok, false);
});

test('voix : chiffres dits en mots ou en nombres, lettres d\'un ID PayPal', () => {
  assert.equal(idDepuisVoix('Deux zéro zéro un quatre, deux huit cinq six huit deux.'), '20014285682');
  assert.equal(idDepuisVoix('200 142 856 82'), '20014285682');
  assert.equal(idDepuisVoix('5 T Y 0 5 0 1 3'), '5TY05013');
  assert.equal(idDepuisVoix('euh, le numéro c\'est sept sept'), '77');
});

test('modèle qui inverse entrées et sorties : la chaîne des soldes le trahit', () => {
  const r = recognizeStatement({ kind: 'csv', text: CSV, colonnes: { id: 'Réf. opération', date: 'Date compta', credit: 'Sorties', debit: 'Entrées' } });
  assert.equal(r.statut, 'DOUTEUX');
  assert.equal(recognizeStatement({ kind: 'csv', text: CSV, colonnes: { id: 'Réf. opération', date: 'Date compta', credit: 'Entrées', debit: 'Sorties' } }).statut, 'CONFORME');
});
