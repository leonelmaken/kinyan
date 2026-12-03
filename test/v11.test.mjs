// v0.14 : chaque refus porte un code machine (statut), pour qu'un site marchand montre au client un message neutre.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createVerifier, demoProvider } from '../src/index.mjs';

test('chaque refus a un statut', async () => {
  const v = createVerifier({ provider: demoProvider() });
  assert.equal((await v.check({ reference: 'DEMO-OK-5000', expectedAmount: '9000' })).statut, 'MONTANT_INSUFFISANT');
  assert.equal((await v.check({ reference: 'abc', expectedAmount: '9000' })).statut, 'REF_INVALIDE');
  assert.equal((await v.check({ reference: 'DEMO-OK-5000', expectedAmount: '5000', currency: 'XOF' })).statut, 'DEVISE');
  assert.equal((await v.check({ reference: 'DEMO-VIEUX', expectedAmount: '5000' })).statut, 'TROP_ANCIEN');
  assert.equal((await v.check({ reference: 'DEMO-OK-5000', expectedAmount: '5000' })).verdict, 'LIVRER');
  assert.equal((await v.check({ reference: 'DEMO-OK-5000', expectedAmount: '5000' })).statut, 'DEJA_UTILISE');
});

import { idDepuisTexte } from '../src/index.mjs';
test('ID tiré du SMS entier collé par le client (MTN, Orange, banque, ID seul)', () => {
  assert.equal(idDepuisTexte("Vous avez transfere 100 XAF a BOUTIQUE TEST (237650000000) le 2026-12-03 13:52:56. Frais 0 XAF. Votre nouveau solde: 1078 XAF. Financial Transaction Id: 20049699050."), '20049699050');
  assert.equal(idDepuisTexte('Transfert de 5000 FCFA vers 699000000 reussi. ID transaction: CI261203.1530.A12345. Nouveau solde: 4500 FCFA.'), 'CI261203.1530.A12345');
  assert.equal(idDepuisTexte('Paiement de 15 000 FCFA effectue au 650000000. Ref: MP261203.1530.B98765.'), 'MP261203.1530.B98765');
  assert.equal(idDepuisTexte('  20014285682 '), '20014285682');
  assert.equal(idDepuisTexte('Envoi 15000 FCFA a 237650000000 ok, numero 20014285683, merci'), '20014285683');   // sans libellé : pas le téléphone
  assert.equal(idDepuisTexte('Bonjour, voici mon paiement'), '');
});
