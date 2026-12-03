// v0.7 : vérification par relevé Mobile Money (sans agrégateur).
// Relevé fictif au format MTN MoMo (pdftotext -layout) : aucun vrai nom, numéro ni montant.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMomoStatement, statementProvider, linesFromPdfItems, createVerifier, memoryStore } from '../src/index.mjs';

const RELEVE = `
 Date et                     Type de            À/De             Nom du             Montant           ID de          Frais        Taxe         Solde             Référence
 3 déc. 2026 12:06           Débit                               OPERATEUR          -1900             20000000001    0.00 FCFA    0.00 FCFA    1 182 FCFA        200819
 3 déc. 2026 10:15           Utilisateur MoMo   +237 60 00       CLIENT             +15000            20000000002    0.00 FCFA    0.00 FCFA    3 082 FCFA        commande
                                                00 00 0          TEST
 2 déc. 2026 20:35           BANK TO MOMO       +237 60 00       BANQUE TEST        +1 250 000        20000000003    0.00 FCFA    0.00 FCFA    21 082 FCFA       -
 2 déc. 2026 12:22           Retrait            60000000         AGENT TEST         -5500             20000000004    70.00        0.00 FCFA    20 082 FCFA       retrait
 1 sept. 2026 09:00          Utilisateur MoMo   +237 60 00       CLIENT             +5000             20000000005    0.00 FCFA    0.00 FCFA    500 FCFA          vieux
 1 déc. 2026 08:00           Utilisateur MoMo   +237 60 00       CLIENT             +7000             20000000006    0.00 FCFA    0.00 FCFA    500 FCFA          x
 1 déc. 2026 08:01           Utilisateur MoMo   +237 60 00       CLIENT             +9000             20000000006    0.00 FCFA    0.00 FCFA    500 FCFA          meme ID
`;

const NOW = Date.parse('2026-12-03T12:00:00Z');

test('lit les lignes : sens, montant, date au fuseau du Cameroun, type', () => {
  const { rows, ignored } = parseMomoStatement(RELEVE);
  assert.equal(rows.length, 7);
  assert.equal(ignored.length, 0);
  const r = rows.find(r => r.transactionId === '20000000002');
  assert.equal(r.sens, 'recu');
  assert.equal(r.amount.minor, 15000n);
  assert.equal(r.type, 'Utilisateur MoMo');
  assert.equal(r.at, '2026-12-03T09:15:00.000Z');            // 10:15 à Douala = 09:15 UTC
  assert.equal(rows.find(r => r.transactionId === '20000000003').amount.minor, 1250000n);   // séparateurs de milliers
  assert.equal(rows.find(r => r.transactionId === '20000000001').sens, 'envoye');
  assert.ok(rows.filter(r => r.transactionId === '20000000006').every(r => r.doublon));
});

const verifier = () => createVerifier({ provider: statementProvider(parseMomoStatement(RELEVE)), store: memoryStore(), now: () => NOW });

test('argent reçu au bon montant : LIVRER, puis le même ID est refusé', async () => {
  const v = verifier();
  assert.equal((await v.check({ reference: '20000000002', expectedAmount: '15000' })).verdict, 'LIVRER');
  assert.equal((await v.check({ reference: '200 000 000 02', expectedAmount: '15000' })).verdict, 'NE_PAS_LIVRER');
});

test('un débit, un montant trop bas, un vieux reçu, un ID en double : jamais LIVRER', async () => {
  const v = verifier();
  assert.equal((await v.check({ reference: '20000000001', expectedAmount: '1900' })).verdict, 'NE_PAS_LIVRER');
  assert.equal((await v.check({ reference: '20000000002', expectedAmount: '20000' })).verdict, 'NE_PAS_LIVRER');
  assert.equal((await v.check({ reference: '20000000005', expectedAmount: '5000' })).verdict, 'NE_PAS_LIVRER');
  assert.equal((await v.check({ reference: '20000000006', expectedAmount: '7000' })).verdict, 'NE_PAS_LIVRER');
  assert.equal((await v.check({ reference: 'MP-PAS-UN-ID', expectedAmount: '7000' })).verdict, 'NE_PAS_LIVRER');
});

test('reconstruit les lignes à partir des morceaux de texte de pdf.js', () => {
  const it = (s, x, y) => ({ str: s, transform: [1, 0, 0, 1, x, y] });
  const text = linesFromPdfItems([
    it('+15000', 300, 500.4), it('3 déc. 2026 10:15', 10, 500), it('Utilisateur MoMo', 80, 500), it('20000000002', 360, 499.2),
    it('Date et', 10, 520),
  ]);
  assert.equal(text.split('\n')[1], '3 déc. 2026 10:15  Utilisateur MoMo  +15000  20000000002');
  assert.equal(parseMomoStatement(text).rows[0].amount.minor, 15000n);
});
