// v0.13 : temps réel par SMS. SMS fictifs au format courant MTN MoMo / Orange Money (à confirmer avec de vrais SMS).
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSmsPaiement } from '../src/index.mjs';

const T = 1796300000000;

test('MTN MoMo : argent reçu', () => {
  const r = parseSmsPaiement({ from: 'MobileMoney', receivedStamp: T,
    text: 'Vous avez recu 15 000 FCFA de CLIENT TEST (237600000000) le 2026-12-03 10:15:00. Message: commande. Votre nouveau solde est de 27 070 FCFA. ID de transaction: 20000000003.' });
  assert.equal(r.ok, true);
  assert.equal(r.sens, 'recu');
  assert.equal(r.amount.minor, 15000n);                 // pas le solde
  assert.equal(r.transactionId, '20000000003');
  assert.equal(r.operateur, 'mtn');
});

test('Orange Money : transfert reçu avec référence à points', () => {
  const r = parseSmsPaiement({ from: 'OrangeMoney', receivedStamp: T,
    text: 'Vous avez recu un transfert de 5000 FCFA du 699000000 CLIENT TEST. ID transaction: CI261203.1530.A12345. Nouveau solde: 9500 FCFA.' });
  assert.equal(r.ok, true);
  assert.equal(r.sens, 'recu');
  assert.equal(r.amount.minor, 5000n);
  assert.equal(r.transactionId, 'CI2612031530A12345');
});

test('argent envoyé : reconnu comme sortie', () => {
  const r = parseSmsPaiement({ from: 'MobileMoney', text: 'Vous avez envoye 2 000 FCFA a AMI TEST (237600000001). Frais 0 FCFA. Nouveau solde 1 182 FCFA. Transaction Id: 20048078409.' });
  assert.equal(r.ok, true);
  assert.equal(r.sens, 'envoye');
  assert.equal(r.amount.minor, 2000n);
});

test('faux expéditeur, publicité, SMS sans ID : ignorés', () => {
  assert.equal(parseSmsPaiement({ from: '+237690000000', text: 'Vous avez recu 50 000 FCFA. ID de transaction: 20099999999.' }).ok, false);
  assert.equal(parseSmsPaiement({ from: 'MTN', text: 'Profitez de 2 Go pour 500 FCFA ce week-end avec MTN, composez *123#' }).ok, false);
  assert.equal(parseSmsPaiement({ from: 'MobileMoney', text: 'Vous avez recu 15 000 FCFA de CLIENT TEST, merci.' }).ok, false);
});

// Vrais SMS (déc. 2026), nom et numéros remplacés.
test('vrai SMS MTN MoMo : 100 XAF reçus, « Financial Transaction Id »', () => {
  const r = parseSmsPaiement({ from: 'MobileMoney', receivedStamp: T,
    text: "Vous avez recu 100 XAF de CLIENT TEST (237600000000) sur votre compte mobile money à 2026-12-03 13:52:56. Message de l'expéditeur: 1. Votre nouveau solde: 1178 XAF. FRAIS: FCFA 0. Financial Transaction Id: 20049699050." });
  assert.equal(r.ok, true);
  assert.equal(r.sens, 'recu');
  assert.equal(r.amount.minor, 100n);
  assert.equal(r.transactionId, '20049699050');
});

test('vraie alerte UBA : débit vers MoMo, référence prise dans Desc', () => {
  const r = parseSmsPaiement({ from: 'UBA', receivedStamp: T,
    text: 'DEBIT \n Amount: XAF1,010.00 \n Account: 110XXXXXXX00 \n Desc: B2W/300120040432617/237600000000/MTNMONEYCM \n Date: 02-12-2026 20:36:20 \n Bal: XAF7,003,664.00 .' });
  assert.equal(r.ok, true);
  assert.equal(r.sens, 'envoye');
  assert.equal(r.amount.minor, 1010n);
  assert.equal(r.transactionId, '300120040432617');
  const c = parseSmsPaiement({ from: 'UBA', text: 'CREDIT Amount: XAF25,000.00 Account: 110XXXXXXX00 Desc: TRF/400123456789012/CLIENT TEST Date: 03-12-2026 09:00:00 Bal: XAF100,000.00' });
  assert.equal(c.sens, 'recu');
  assert.equal(c.amount.minor, 25000n);
});

test('code de connexion MTN (même expéditeur) : jamais pris pour un paiement', () => {
  const r = parseSmsPaiement({ from: 'MobileMoney', text: "<#> Y'ello. Entrez le code suivant:0000 pour completer votre login. Soyez prudent. NE PARTAGEZ PAS ce code." });
  assert.equal(r.ok, false);
});

test('payeur : seuls les 4 derniers chiffres du numéro qui a payé sont gardés', () => {
  const m = parseSmsPaiement({ from: 'MobileMoney', text: "Vous avez recu 100 XAF de CLIENT TEST (237600001234) sur votre compte mobile money. Votre nouveau solde: 1178 XAF. Financial Transaction Id: 20049699050." });
  assert.equal(m.payeur4, '1234');
  const o = parseSmsPaiement({ from: 'OrangeMoney', text: 'Vous avez recu un transfert de 5000 FCFA du 699005678 CLIENT TEST. ID transaction: CI261203.1530.A12345. Nouveau solde: 9500 FCFA.' });
  assert.equal(o.payeur4, '5678');
  const e = parseSmsPaiement({ from: 'MobileMoney', text: 'Vous avez envoye 2 000 FCFA a AMI TEST (237600000001). Nouveau solde 1 182 FCFA. Transaction Id: 20048078409.' });
  assert.equal(e.payeur4, null);                        // argent sorti : pas de payeur
});
