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
