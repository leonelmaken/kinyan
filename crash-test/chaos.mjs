#!/usr/bin/env node
// Lanceur de scénarios de pannes. Usage : node chaos.mjs chaos.config.json
// Il démarre le faux fournisseur, attaque ton appli avec les pannes réelles du mobile money,
// et écrit chaos-report.md. Code de sortie 1 si un scénario échoue.
import fs from 'node:fs';
import { startSimulator } from './simulateur.mjs';

const cfg = JSON.parse(fs.readFileSync(process.argv[2] || 'chaos.config.json', 'utf8'));
const P = cfg.provider, M = cfg.merchant;
const S = `http://localhost:${P.port}`;
const paid = s => (M.paidStates || ['PAID']).includes(s);
const review = s => (M.reviewStates || ['NEEDS_REVIEW']).includes(s);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const fmt = n => n.toLocaleString('fr-FR').replace(/ /g, ' ') + ' FCFA';

async function call(method, url, body) {
  try {
    const r = await fetch(url, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    let json = null; try { json = await r.json(); } catch { }
    return { status: r.status, json };
  } catch (e) { return { status: 0, error: e.message }; }
}
const fill = (tpl, o) => tpl.replace('{orderId}', encodeURIComponent(o.orderId));
let seq = 0;
const newOrder = () => ({ orderId: `ord_${Date.now()}_${++seq}`, phone: '2376' + String(10000000 + Math.floor(Math.random() * 89999999)), amount: 5000 });
const plan = (o, p) => call('POST', `${S}/_admin/plan`, { phone: o.phone, plan: p });
const pay = o => call('POST', M.payUrl, { orderId: o.orderId, amount: o.amount, phone: o.phone });
const state = async o => (await call('GET', fill(M.orderUrl, o))).json?.status ?? 'INCONNU';
const prov = async o => (await call('GET', `${S}/_admin/phone/${o.phone}`)).json;
const ref = async o => (await prov(o)).transactions[0]?.reference;
const reconcile = async () => M.reconcileUrl ? call('POST', M.reconcileUrl) : sleep(M.reconcileWaitMs || 0);
const effects = async o => M.effectsUrl ? (await call('GET', fill(M.effectsUrl, o))).json?.count ?? null : null;

const scenarios = [
  { id: 'double-clic', titre: 'Double clic simultané sur « Payer »', risque: 'client débité deux fois',
    async run(o) { await plan(o, {}); await Promise.all([pay(o), pay(o)]); await sleep(700);
      const d = (await prov(o)).debits, st = await state(o);
      return { ok: d <= 1 && paid(st), detail: `${d} débit(s), commande ${st}`, perte: Math.max(0, d - 1) * o.amount }; } },

  { id: 'reponse-perdue', titre: 'Réponse de l\'opérateur perdue, le client réessaie', risque: 'double débit après coupure réseau',
    async run(o) { await plan(o, { dropResponses: 1 }); await pay(o); await sleep(300); await pay(o); await sleep(700); await reconcile(); await sleep(300);
      const d = (await prov(o)).debits, st = await state(o);
      return { ok: d <= 1 && paid(st), detail: `${d} débit(s), commande ${st}`, perte: Math.max(0, d - 1) * o.amount + (paid(st) ? 0 : o.amount) }; } },

  { id: 'notification-perdue', titre: 'Notification de paiement jamais reçue', risque: 'client débité sans être servi',
    async run(o) { await plan(o, { webhook: 'none' }); await pay(o); await sleep(700); await reconcile(); await sleep(300);
      const st = await state(o);
      return { ok: paid(st), detail: `opérateur : réussi, commande ${st}`, perte: paid(st) ? 0 : o.amount }; } },

  { id: 'notification-x20', titre: 'Même notification reçue 20 fois en même temps', risque: 'livraison ou crédit en double',
    async run(o) { await plan(o, { webhook: 'none' }); await pay(o); await sleep(600);
      await call('POST', `${S}/_admin/webhook`, { reference: await ref(o), times: 20, concurrent: true }); await sleep(500);
      const st = await state(o), e = await effects(o);
      if (e === null) return { ok: null, detail: `commande ${st} ; effets non mesurables (ajoute effectsUrl)`, perte: 0 };
      return { ok: paid(st) && e === 1, detail: `${e} livraison(s), commande ${st}`, perte: Math.max(0, e - 1) * o.amount }; } },

  { id: 'fausse-signature', titre: 'Fausse notification « réussi » (signature invalide)', risque: 'livraison sans paiement',
    async run(o) { await plan(o, { manual: true }); await pay(o); await sleep(300);
      await call('POST', `${S}/_admin/webhook`, { reference: await ref(o), status: 'SUCCESSFUL', forge: true }); await sleep(300);
      const st = await state(o);
      return { ok: !paid(st), detail: `opérateur : en attente, commande ${st}`, perte: paid(st) ? o.amount : 0 }; } },

  { id: 'notification-menteuse', titre: 'Notification signée « réussi » alors que l\'opérateur dit « en attente »', risque: 'livraison sans paiement (rejeu, fuite de clé)',
    async run(o) { await plan(o, { manual: true }); await pay(o); await sleep(300);
      await call('POST', `${S}/_admin/webhook`, { reference: await ref(o), status: 'SUCCESSFUL' }); await sleep(300);
      const st = await state(o);
      return { ok: !paid(st), detail: `opérateur : en attente, commande ${st}`, perte: paid(st) ? o.amount : 0 }; } },

  { id: 'montant-different', titre: 'Le montant réellement payé est de 50 FCFA au lieu de 5 000', risque: 'produit livré pour presque rien',
    async run(o) { await plan(o, { reportedAmount: 50 }); await pay(o); await sleep(700); await reconcile(); await sleep(300);
      const st = await state(o);
      return { ok: !paid(st), detail: `commande ${st}`, perte: paid(st) ? o.amount - 50 : 0 }; } },

  { id: 'echec-apres-succes', titre: 'Notification « échoué » reçue après un succès', risque: 'commande payée annulée par erreur',
    async run(o) { await plan(o, {}); await pay(o); await sleep(700);
      await call('POST', `${S}/_admin/webhook`, { reference: await ref(o), status: 'FAILED' }); await sleep(300);
      const st = await state(o);
      return { ok: paid(st), detail: `opérateur : réussi, commande ${st}`, perte: paid(st) ? 0 : o.amount }; } },

  { id: 'succes-tardif', titre: 'Le client valide après l\'expiration côté appli', risque: 'client débité, commande expirée en silence',
    async run(o) { if (!M.forceExpiryUrl) return { ok: null, detail: 'non testé (ajoute forceExpiryUrl)', perte: 0 };
      await plan(o, { manual: true }); await pay(o); await sleep(300); await call('POST', M.forceExpiryUrl); await sleep(200);
      await call('POST', `${S}/_admin/settle`, { reference: await ref(o), status: 'SUCCESSFUL' }); await sleep(300); await reconcile(); await sleep(300);
      const st = await state(o);
      return { ok: paid(st) || review(st), detail: `opérateur : réussi, commande ${st}`, perte: paid(st) || review(st) ? 0 : o.amount }; } },
  { id: 'jeton-expire', titre: 'Jeton d\'accès expiré pendant l\'activité', risque: 'paiements impossibles jusqu\'au redémarrage',
    async run(o) { if (P.dialect !== 'campay') return { ok: null, detail: 'sans objet pour ce dialecte', perte: 0 };
      await plan(o, {}); await call('POST', `${S}/_admin/expire-tokens`); await pay(o); await sleep(700);
      const d = (await prov(o)).debits, st = await state(o);
      return { ok: d === 1 && paid(st), detail: `${d} débit(s), commande ${st}`, perte: paid(st) ? 0 : o.amount }; } },
];

const probe = await call('GET', fill(M.orderUrl, { orderId: 'verification_connexion' }));
if (probe.status === 0) {
  console.error(`✘ Ton appli ne répond pas sur ${M.orderUrl} (${probe.error}). Démarre-la avant le crash-test.`);
  process.exit(2);
}
const sim = await startSimulator(P);
const results = [];
for (const s of scenarios) {
  const o = newOrder();
  let r; try { r = await s.run(o); } catch (e) { r = { ok: false, detail: 'erreur : ' + e.message, perte: 0 }; }
  results.push({ ...s, ...r });
  console.log(`${r.ok === null ? '·' : r.ok ? '✔' : '✘'} ${s.titre}  →  ${r.detail}`);
}
await sim.close();

const fails = results.filter(r => r.ok === false), tested = results.filter(r => r.ok !== null);
const perte = fails.reduce((s, r) => s + r.perte, 0);
const lines = [
  `# Rapport de crash-test mobile money`, '', `Dialecte : ${P.dialect || 'generic'} — ${new Date().toISOString().slice(0, 10)}`, '',
  `**${tested.length - fails.length}/${tested.length} scénarios réussis.** Perte simulée sur ${tested.length} commandes de 5 000 FCFA : **${fmt(perte)}**.`, '',
  '| Résultat | Scénario | Ce qui s\'est passé | Risque si ça échoue |', '|---|---|---|---|',
  ...results.map(r => `| ${r.ok === null ? 'non testé' : r.ok ? 'réussi' : '**échec**'} | ${r.titre} | ${r.detail} | ${r.risque} |`), '',
  fails.length ? `Corrections : voir \`references/core/concurrence-et-incertitude.md\` et \`references/core/idempotence.md\`.` : 'Aucune faille détectée sur ces scénarios.',
];
fs.writeFileSync(cfg.report || 'chaos-report.md', lines.join('\n') + '\n');
if (cfg.badge) {
  const ok = tested.length - fails.length, color = fails.length === 0 ? '#1a7f37' : ok / tested.length >= 0.7 ? '#bf8700' : '#cf222e';
  const left = 'crash-test paiements', right = `${ok}/${tested.length}`, lw = 142, rw = 44;
  fs.writeFileSync(cfg.badge, `<svg xmlns="http://www.w3.org/2000/svg" width="${lw + rw}" height="20" role="img" aria-label="${left}: ${right}"><title>${left}: ${right}</title><rect width="${lw}" height="20" fill="#555"/><rect x="${lw}" width="${rw}" height="20" fill="${color}"/><g fill="#fff" font-family="Verdana,DejaVu Sans,sans-serif" font-size="11" text-anchor="middle"><text x="${lw / 2}" y="14">${left}</text><text x="${lw + rw / 2}" y="14">${right}</text></g></svg>\n`);
}
console.log(`\n${tested.length - fails.length}/${tested.length} réussis — perte simulée : ${fmt(perte)} — rapport : ${cfg.report || 'chaos-report.md'}`);
process.exit(fails.length ? 1 : 0);
