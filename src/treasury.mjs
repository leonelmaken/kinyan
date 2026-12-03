// Trésorerie quand l'argent est réparti entre plusieurs PSP (principal + secours).
//
// Trois questions auxquelles une plateforme à wallets doit savoir répondre chaque jour :
//  1. Le total des wallets de mes clients est-il couvert par l'argent réellement détenu chez mes PSP ?
//     (rafraîchir des statuts toutes les 150 s ne répond PAS à cette question)
//  2. Ce retrait, je le fais partir de quel PSP, sans transfert manuel entre PSP ?
//  3. Quand faut-il rééquilibrer, et de combien ?
//
// Kinyan calcule et propose. Il ne transfère rien : exécuter un mouvement de fonds reste chez toi et tes PSP
// (sinon Kinyan deviendrait lui-même un service de paiement régulé).
import { money, add, sub, format, toDecimal } from './money.mjs';

const zero = c => money(0n, c, { minor: true });
const sum = (list, c) => list.reduce((s, m) => add(s, m), zero(c));
const pick = (list, c) => list.filter(x => x.currency === c);

// wallets  : [{ id, balance: money }]                       ce que tu dois à tes clients (ton registre)
// psps     : [{ name, balance: money, inTransit?: money }]   relevé des soldes chez chaque PSP (+ virements entre PSP en cours)
// pending  : { payouts?: money[], feesDue?: money[] }        retraits déjà promis, frais non encore prélevés
// Retour   : un constat par devise, avec l'écart et sa gravité.
export function reconcileFloat({ wallets, psps, pending = {}, toleranceMinor = 0n, currency }) {
  const currencies = currency ? [currency] : [...new Set([...wallets.map(w => w.balance.currency), ...psps.map(p => p.balance.currency)])];
  return currencies.map(c => {
    const owed = sum(pick(wallets.map(w => w.balance), c), c);
    const held = sum([...pick(psps.map(p => p.balance), c), ...pick(psps.map(p => p.inTransit).filter(Boolean), c)], c);
    const promised = sum([...pick(pending.payouts || [], c), ...pick(pending.feesDue || [], c)], c);
    const need = add(owed, promised);
    const gapMinor = held.minor - need.minor;                 // négatif = il manque de l'argent
    const abs = gapMinor < 0n ? -gapMinor : gapMinor;
    let verdict, gravite;
    if (abs <= BigInt(toleranceMinor)) { verdict = 'EQUILIBRE'; gravite = 'aucune'; }
    else if (gapMinor < 0n) { verdict = 'MANQUE'; gravite = 'haute'; }
    else { verdict = 'EXCEDENT'; gravite = 'moyenne'; }
    const detail = psps.filter(p => p.balance.currency === c).map(p => ({ psp: p.name, solde: format(p.balance), part: held.minor ? Number(p.balance.minor * 10000n / held.minor) / 100 : 0 }));
    return { devise: c, verdict, gravite, du_aux_clients: format(owed), promis: format(promised), detenu_chez_psp: format(held),
      ecart: `${gapMinor < 0n ? '-' : ''}${toDecimal(money(abs, c, { minor: true }))} ${c}`, detail,
      explication: verdict === 'MANQUE' ? "Tes PSP détiennent moins que ce que tu dois. Cherche : paiement crédité au wallet sans encaissement réel, retrait parti deux fois, frais non comptés, ou succès compté chez le mauvais PSP."
        : verdict === 'EXCEDENT' ? "Tes PSP détiennent plus que ce que tu dois. Cherche : encaissement réel jamais crédité au wallet (client lésé), remboursement non enregistré, ou double paiement à rembourser."
        : 'Le total des wallets est couvert, à la tolérance près.' };
  });
}

// Choisit le PSP qui paie un retrait, sans transfert entre PSP.
// psps : [{ name, balance: money, payoutOk?: boolean, reserve?: money, priority?: number }]
// Règle : PSP disponible, avec assez de liquidité au-dessus de sa réserve ; à égalité, priorité puis plus gros solde.
export function routePayout(amount, psps) {
  const ok = psps.filter(p => p.balance.currency === amount.currency && p.payoutOk !== false)
    .map(p => ({ ...p, free: p.balance.minor - (p.reserve?.minor ?? 0n) }))
    .filter(p => p.free >= amount.minor)
    .sort((a, b) => (a.priority ?? 9) - (b.priority ?? 9) || (b.free > a.free ? 1 : b.free < a.free ? -1 : 0));
  if (!ok.length) return { psp: null, raison: `Aucun PSP n'a ${format(amount)} disponibles au-dessus de sa réserve. Rééquilibre avant de payer, ou paie en plusieurs fois.` };
  return { psp: ok[0].name, raison: `${ok[0].name} a ${format(money(ok[0].free, amount.currency, { minor: true }))} disponibles.` };
}

// Propose des transferts entre PSP quand la répartition s'écarte trop de la cible.
// targets : { camerpay: 0.8, mycoolpay: 0.2 } ; thresholdShare : écart toléré (0.15 = 15 points)
// minTransfer : en dessous, on ne bouge rien (un transfert coûte des frais).
export function planRebalance(psps, { targets, thresholdShare = 0.15, minTransfer }) {
  if (!psps.length) return [];
  const c = psps[0].balance.currency;
  const total = sum(psps.map(p => p.balance), c).minor;
  if (total === 0n) return [];
  const bps = x => BigInt(Math.round(x * 10000));
  const diff = psps.map(p => ({ name: p.name, delta: p.balance.minor - (total * bps(targets[p.name] ?? 0)) / 10000n }));
  const worst = diff.reduce((m, d) => (d.delta < 0n ? -d.delta : d.delta) > m ? (d.delta < 0n ? -d.delta : d.delta) : m, 0n);
  if (worst * 10000n < total * bps(thresholdShare)) return [];
  const givers = diff.filter(d => d.delta > 0n).sort((a, b) => (b.delta > a.delta ? 1 : -1));
  const takers = diff.filter(d => d.delta < 0n).map(d => ({ ...d, need: -d.delta })).sort((a, b) => (b.need > a.need ? 1 : -1));
  const plan = [];
  for (const g of givers) {
    let left = g.delta;
    for (const t of takers) {
      if (left <= 0n || t.need <= 0n) continue;
      const amt = left < t.need ? left : t.need;
      if (minTransfer && amt < minTransfer.minor) continue;
      plan.push({ de: g.name, vers: t.name, montant: format(money(amt, c, { minor: true })) });
      left -= amt; t.need -= amt;
    }
  }
  return plan;
}

export { sub };
