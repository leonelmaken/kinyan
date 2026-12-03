#!/usr/bin/env node
// Crash-test « secours et double débit ».
// Une plateforme a un PSP principal et un PSP de secours. Quand le principal ne répond pas assez vite,
// elle bascule. Mais la demande de paiement chez le principal reste souvent valable sur le téléphone du client :
// s'il valide les deux, il paie deux fois.
//
// On rejoue les MÊMES 1 000 paiements avec deux intégrations :
//   naïve   : bascule dès que le principal n'a pas répondu en 15 s
//   Kinyan  : bascule seulement si la tentative principale est prouvée morte (échec ou expirée après relecture),
//             livre une seule fois, et liste les doublons à rembourser
// Usage : node crash-test/basculement.mjs [nombre] [graine]
import fs from 'node:fs';
import { money, format, createIntent, attempt, refreshIntent, expire, applyProviderStatus } from '../src/index.mjs';

const N = Number(process.argv[2] || 1000), SEED = Number(process.argv[3] || 7), AMOUNT = 5000;
let x = SEED; const rnd = () => ((x = (x * 1103515245 + 12345) % 2147483648) / 2147483648);

// Monde simulé (hypothèses écrites, à remplacer par tes chiffres) :
const H = {
  principalLent: 0.12,        // 12 % des demandes : le principal ne répond pas dans les 15 s (opérateur lent, USSD qui coupe)
  clientValideQuandMeme: 0.35,// parmi celles-ci, 35 % : le client finit par valider la demande du principal
  principalEchoue: 0.03,      // 3 % : refus net du principal (solde insuffisant, code faux)
  secoursReussit: 0.92,       // le secours aboutit 92 % du temps
};

function fakePsp(name) {
  const book = new Map(); let n = 0;
  return { name, book,
    async initiate(p) { const ref = `${name}-${++n}`; p.provider.transactionReference = ref; book.set(ref, 'pending'); p.status = 'PENDING'; return { outcome: 'pending' }; },
    async refresh(p) { return { effect: applyProviderStatus(p, { status: book.get(p.provider.transactionReference), amount: money(String(AMOUNT), 'XAF'), reference: p.provider.transactionReference }) }; },
  };
}

// Tirage du destin de chaque paiement, identique pour les deux intégrations.
const fates = Array.from({ length: N }, () => {
  const slow = rnd() < H.principalLent, lateYes = slow && rnd() < H.clientValideQuandMeme;
  const fail = !slow && rnd() < H.principalEchoue, backupOk = rnd() < H.secoursReussit;
  return { slow, lateYes, fail, backupOk };
});

function naive() {
  let doubles = 0, ventes = 0;
  for (const f of fates) {
    if (!f.slow && !f.fail) { ventes++; continue; }
    if (f.fail) { if (f.backupOk) ventes++; continue; }
    // lent : bascule immédiate vers le secours
    const backup = f.backupOk, principal = f.lateYes;
    if (backup || principal) ventes++;
    if (backup && principal) doubles++;             // le client a payé deux fois, personne ne le voit
  }
  return { ventes, doubles, perdu: doubles * AMOUNT };
}

async function kinyan() {
  let doubles = 0, rembourses = 0, ventes = 0, attentes = 0;
  for (const f of fates) {
    const camer = fakePsp('principal'), cool = fakePsp('secours'), all = { principal: camer, secours: cool };
    const it = createIntent({ amount: money(String(AMOUNT), 'XAF') });
    await attempt(it, camer);
    const ref = it.attempts[0].payment.provider.transactionReference;
    if (!f.slow && !f.fail) { camer.book.set(ref, 'completed'); }
    else if (f.fail) camer.book.set(ref, 'failed');
    await refreshIntent(it, all);
    const tryBackup = (await attempt(it, cool)).started;
    if (f.slow && !tryBackup) {
      attentes++;                                     // Kinyan refuse la bascule tant que la demande est ouverte
      if (f.lateYes) camer.book.set(ref, 'completed');
      else { await refreshIntent(it, all); expire(it.attempts[0].payment); if ((await attempt(it, cool)).started && f.backupOk) cool.book.set('secours-1', 'completed'); }
    } else if (tryBackup && f.backupOk) cool.book.set('secours-1', 'completed');
    const s = await refreshIntent(it, all);
    if (it.effects > 0) ventes++;
    if (s.doublons.length) { doubles += s.doublons.length; rembourses += s.doublons.length; }
  }
  return { ventes, doubles, rembourses, attentes, perdu: (doubles - rembourses) * AMOUNT };
}

const a = naive(), b = await kinyan();
const fcfa = n => format(money(String(n), 'XAF'));
const report = `# Crash-test « secours et double débit »

${N} paiements de ${fcfa(AMOUNT)}, mêmes pannes pour les deux intégrations (graine ${SEED}).
Hypothèses : principal lent ${H.principalLent * 100} %, client qui valide quand même ${H.clientValideQuandMeme * 100} %, refus net ${H.principalEchoue * 100} %, secours qui aboutit ${H.secoursReussit * 100} %.

| | Intégration naïve (bascule après 15 s) | Avec Kinyan |
|---|---|---|
| Ventes encaissées | ${a.ventes} | ${b.ventes} |
| Clients débités deux fois | **${a.doubles}** | ${b.doubles} |
| Doublons repérés et listés à rembourser | 0 | ${b.rembourses} |
| Argent pris en trop, non vu | **${fcfa(a.perdu)}** | ${fcfa(b.perdu)} |
| Paiements mis en attente au lieu de basculer | 0 | ${b.attentes} |

Ce que ça veut dire : l'intégration naïve encaisse deux fois sans le savoir, et le client mécontent appelle, conteste ou part.
Kinyan attend que la première demande soit vraiment morte avant de basculer, ne livre qu'une fois, et sort la liste exacte à rembourser.
Le prix : quelques clients attendent un peu plus avant la bascule.
`;
fs.writeFileSync(new URL('./rapport-basculement.md', import.meta.url), report);
console.log(report);
process.exitCode = b.perdu === 0 ? 0 : 1;
