// Registre à trois montants et rapprochement.
//   demandé    : ce que l'appli a demandé au client
//   confirmé   : ce que le fournisseur dit avoir encaissé
//   réglé      : ce que l'entreprise reçoit vraiment (net de frais, parfois dans une autre devise :
//                USD, EUR ou stablecoin USDC/USDT réglé « sous » le mobile money)
import { money, sub, add, convert, driftBps, format, equals } from './money.mjs';

// settlement : { gross, fee, net, fxRate?, batchId, settledAt }  (gross/fee/net créés avec money())
export function recordSettlement(p, s) {
  if (!s.batchId) throw new Error('batchId obligatoire (référence du relevé ou du lot)');
  p.settlements.push({ ...s, recordedAt: new Date().toISOString() });
}

// Rapproche une liste de paiements. Retourne les écarts, chacun avec un code, une gravité et une explication.
export function reconcile(payments, { now = new Date(), maxSettlementDays = 3, fxToleranceBps = 150 } = {}) {
  const issues = [];
  const seenBatches = new Map();
  const push = (p, code, severity, message, amount = null) => issues.push({ paymentId: p.id, code, severity, message, amount: amount ? format(amount) : null });

  for (const p of payments) {
    for (const s of p.settlements) {
      const key = `${s.batchId}:${p.id}`;
      if (seenBatches.has(key)) push(p, 'REGLEMENT_EN_DOUBLE', 'haute', `Le lot ${s.batchId} apparaît deux fois pour ce paiement`, s.net);
      seenBatches.set(key, true);
      try {
        if (!equals(add(s.net, s.fee), s.gross)) push(p, 'NET_INCOHERENT', 'haute', `brut ${format(s.gross)} ≠ net ${format(s.net)} + frais ${format(s.fee)}`);
      } catch { push(p, 'DEVISES_MELANGEES', 'haute', 'brut, net et frais doivent être dans la même devise'); }
      if (!['PAID', 'NEEDS_REVIEW', 'REVERSED'].includes(p.status))
        push(p, 'REGLE_MAIS_PAS_PAYE', 'haute', `Argent reçu (${format(s.net)}) pour un paiement en état ${p.status} : succès tardif ou paiement fantôme`, s.net);

      if (s.gross.currency === p.requested.currency) {
        if (!equals(s.gross, p.confirmed || p.requested)) push(p, 'BRUT_DIFFERENT', 'moyenne', `brut réglé ${format(s.gross)} ≠ confirmé ${format(p.confirmed || p.requested)}`);
      } else if (s.fxRate) {
        const expected = convert(p.confirmed || p.requested, s.gross.currency, s.fxRate);
        const bps = driftBps(expected, s.gross);
        if (bps > fxToleranceBps) push(p, 'ECART_DE_CHANGE', 'moyenne', `attendu ${format(expected)} au taux ${s.fxRate}, réglé ${format(s.gross)} (écart ${(bps / 100).toFixed(2)} %)`, s.gross);
      } else push(p, 'TAUX_MANQUANT', 'moyenne', `réglé en ${s.gross.currency} sans taux de change enregistré`);
    }
    if (p.status === 'PAID' && p.settlements.length === 0) {
      const paidAt = new Date([...p.history].reverse().find(h => h.to === 'PAID')?.at || now);
      const days = (now - paidAt) / 86400000;
      if (days > maxSettlementDays) push(p, 'REGLEMENT_MANQUANT', 'haute', `payé depuis ${Math.floor(days)} jour(s), aucun règlement reçu`, p.confirmed || p.requested);
    }
  }
  return issues;
}

// Totaux par devise : demandé, confirmé, réglé net, frais.
export function totals(payments) {
  const t = {};
  const bucket = c => (t[c] ||= { demande: money(0n, c, { minor: true }), confirme: money(0n, c, { minor: true }), regle_net: money(0n, c, { minor: true }), frais: money(0n, c, { minor: true }) });
  for (const p of payments) {
    bucket(p.requested.currency).demande = add(bucket(p.requested.currency).demande, p.requested);
    if (p.confirmed) bucket(p.confirmed.currency).confirme = add(bucket(p.confirmed.currency).confirme, p.confirmed);
    for (const s of p.settlements) {
      const b = bucket(s.net.currency);
      b.regle_net = add(b.regle_net, s.net); b.frais = add(b.frais, s.fee);
    }
  }
  return Object.fromEntries(Object.entries(t).map(([c, v]) => [c, Object.fromEntries(Object.entries(v).map(([k, m]) => [k, format(m)]))]));
}

export { sub };
