// v0.9 : reconnaissance automatique du modèle de relevé et contrôle de conformité (relevé fictif).
import test from 'node:test';
import assert from 'node:assert/strict';
import { recognizeStatement } from '../src/index.mjs';

// Relevé MoMo fictif, tel que la page l'envoie : en-têtes, solde, puis date, type, montant, ID, frais, taxe, solde.
const L = [
  'Détails de la transaction  Solde Disponible: 26 070 FCFA',
  'Date et  Type de  À/De  Nom du  Montant  ID de  Frais  Taxe  Solde  Référence',
  '3 déc. 2026 12:06  Débit  -1000  20000000004  0.00 FCFA  0.00 FCFA  26 070 FCFA',
  '3 déc. 2026 10:15  Utilisateur MoMo  +15000  20000000003  0.00 FCFA  0.00 FCFA  27 070 FCFA',
  '2 déc. 2026 12:22  Retrait  -5500  20000000002  70.00  0.00 FCFA  12 070 FCFA',
  '2 déc. 2026 09:00  BANK TO MOMO  +10000  20000000001  0.00 FCFA  0.00 FCFA  17 640 FCFA',
];
const META = { producer: 'pdfmake', creator: 'pdfmake', modDate: null, eof: 1, pages: 1, textChars: 900 };
const run = (lines, meta = META) => recognizeStatement({ kind: 'pdf', text: lines.join('\n'), meta });

test('relevé MoMo intact : reconnu et conforme', () => {
  const r = run(L);
  assert.equal(r.profil.id, 'mtn-momo-pdf');
  assert.equal(r.statut, 'CONFORME', JSON.stringify(r.controles));
  assert.equal(r.rows.length, 4);
});

test('montant retouché ou ligne ajoutée : douteux, aucune ligne gardée', () => {
  const a = [...L]; a[3] = a[3].replace('+15000', '+150000');
  assert.equal(run(a).statut, 'DOUTEUX');
  assert.equal(run(a).rows.length, 0);
  const b = [...L]; b.splice(3, 0, '3 déc. 2026 11:00  Utilisateur MoMo  +50000  20000000099  0.00 FCFA  0.00 FCFA  77 070 FCFA');
  assert.equal(run(b).statut, 'DOUTEUX');
});

test('fausse ligne en tête avec solde recalculé : l\'en-tête la trahit', () => {
  const c = [...L]; c.splice(2, 0, '3 déc. 2026 23:00  Utilisateur MoMo  +50000  20000000005  0.00 FCFA  0.00 FCFA  76 070 FCFA');
  const r = run(c);
  assert.equal(r.statut, 'DOUTEUX');
  assert.ok(r.controles.some(x => !x.ok && /en-tête/.test(x.nom)));
});

test('PDF réenregistré ou modifié : douteux', () => {
  assert.equal(run(L, { ...META, producer: 'Microsoft Word' }).statut, 'DOUTEUX');
  assert.equal(run(L, { ...META, modDate: 'D:20261203' }).statut, 'DOUTEUX');
  assert.equal(run(L, { ...META, eof: 2 }).statut, 'DOUTEUX');
});

test('scan, document inconnu : illisible ou non reconnu', () => {
  assert.equal(recognizeStatement({ kind: 'pdf', text: '', meta: { textChars: 0 } }).statut, 'ILLISIBLE');
  assert.equal(recognizeStatement({ kind: 'pdf', text: 'Facture numéro 12 pour le client, total à payer cinq mille francs CFA', meta: { producer: 'Word' } }).statut, 'NON_RECONNU');
  assert.equal(recognizeStatement({ kind: 'csv', text: 'nom,age\nPaul,30' }).statut, 'NON_RECONNU');
});

test('CSV PayPal : reconnu comme PayPal, signalé « pas encore éprouvé »', () => {
  const csv = '"Date","Time","TimeZone","Name","Type","Status","Currency","Gross","Fee","Net","Transaction ID"\n"12/02/2026","14:05:00","PST","X","Payment","Completed","USD","10.00","0","10.00","5TY05013RG002845M"\n';
  const r = recognizeStatement({ kind: 'csv', text: csv });
  assert.equal(r.profil.id, 'paypal-csv');
  assert.equal(r.statut, 'CONFORME');
  assert.ok(r.controles.some(c => /éprouvé/.test(c.nom)));
});
