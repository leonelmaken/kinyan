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
