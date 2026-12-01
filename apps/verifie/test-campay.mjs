// Test réel en bac à sable CamPay : demande un petit montant au numéro de test MTN, attend le résultat,
// puis passe la référence dans « Vérifie avant de livrer ». Les clés sont lues dans le .env, jamais affichées.
// Lancer : node --env-file=apps/verifie/.env apps/verifie/test-campay.mjs [numéro] [montant]
import { campayProvider, createPayment, money, createVerifier, memoryStore } from '../../src/index.mjs';

const clean = v => String(v || '').replace(/\s+#.*$/, '').trim();
const cp = campayProvider({ baseUrl: clean(process.env.CAMPAY_URL) || 'https://demo.campay.net',
  username: clean(process.env.CAMPAY_USERNAME), password: clean(process.env.CAMPAY_PASSWORD) });
const numero = process.argv[2] || '237677777777';
const montant = process.argv[3] || '100';

const p = createPayment({ amount: money(montant, 'XAF'), debitParty: [{ key: 'msisdn', value: numero }],
  metadata: { description: 'Test Kinyan' } });
console.log(`1) Demande de ${montant} F au numéro de test ${numero}…`);
const out = await cp.initiate(p);
console.log(`   -> ${out.outcome}  (statut : ${p.status}, référence CamPay : ${p.provider.transactionReference ?? 'aucune'})`);
if (out.outcome !== 'pending') { console.log('   Détail :', JSON.stringify(out.error ?? null)); process.exit(1); }

console.log('2) On attend que le « client » valide…');
for (let i = 0; i < 12 && !['PAID', 'FAILED', 'NEEDS_REVIEW'].includes(p.status); i++) {
  await new Promise(r => setTimeout(r, 5000));
  await cp.refresh(p);
  console.log(`   ${5 * (i + 1)} s : ${p.status}`);
}
if (p.status === 'NEEDS_REVIEW') console.log('   Raison :', JSON.stringify(p.history.at(-1)));

const ver = createVerifier({ provider: cp, store: memoryStore() });
const ref = p.provider.transactionReference;
console.log(`3) Vérifie avant de livrer, référence ${ref} :`);
console.log('   1er essai :', JSON.stringify(await ver.check({ reference: ref, expectedAmount: Number(montant) })));
console.log('   2e essai  :', JSON.stringify(await ver.check({ reference: ref, expectedAmount: Number(montant) })));
console.log('   faux reçu :', JSON.stringify(await ver.check({ reference: 'FAUX-' + Date.now(), expectedAmount: Number(montant) })));
