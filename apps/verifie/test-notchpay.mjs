// Test réel en mode test Notch Pay : crée un paiement, le relit, puis passe la référence dans l'outil.
// La clé est lue dans le .env, jamais affichée. Lancer : node --env-file=apps/verifie/.env apps/verifie/test-notchpay.mjs
import { notchpayProvider, createPayment, money, createVerifier, memoryStore } from '../../src/index.mjs';

const clean = v => String(v || '').replace(/\s+#.*$/, '').trim();
const np = notchpayProvider({ publicKey: clean(process.env.NOTCHPAY_PUBLIC_KEY) });
const p = createPayment({ amount: money('500', 'XAF'), debitParty: [{ key: 'msisdn', value: '+237670000000' }],
  metadata: { description: 'Test Kinyan' } });

console.log('1) Création d\'un paiement de 500 F en mode test…');
const out = await np.initiate(p);
console.log(`   -> ${out.outcome} (statut : ${p.status}) ${out.error ? JSON.stringify(out.error) : ''}`);
if (out.redirectUrl) console.log('   Page de paiement de test :', out.redirectUrl);

console.log('2) Relecture chez Notch Pay…');
const J = x => JSON.stringify(x, (k, v) => typeof v === 'bigint' ? String(v) : v);
console.log('   notre id      :', p.id, '->', J(await np.lookup(p.id).catch(e => ({ erreur: e.message }))));
console.log('   réf Notch Pay :', p.provider.transactionReference, '->', J(await np.lookup(p.provider.transactionReference).catch(e => ({ erreur: e.message }))));

const ver = createVerifier({ provider: np, store: memoryStore() });
console.log('3) Vérifie avant de livrer :');
console.log('   ce paiement :', JSON.stringify(await ver.check({ reference: p.id, expectedAmount: 500 })));
console.log('   faux reçu   :', JSON.stringify(await ver.check({ reference: 'FAUX-' + Date.now(), expectedAmount: 500 })));
