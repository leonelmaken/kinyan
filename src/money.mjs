// Argent exact, toutes devises. Entiers (BigInt) en unités mineures, jamais de float.
// XAF/XOF : 0 décimale. USD/EUR : 2. Stablecoins (USDC/USDT) : 6.

export const EXPONENTS = Object.freeze({
  XAF: 0, XOF: 0, UGX: 0, RWF: 0, GNF: 0, KMF: 0,
  NGN: 2, KES: 2, GHS: 2, TZS: 2, ZAR: 2, MAD: 2, EGP: 2, CDF: 2, ZMW: 2,
  USD: 2, EUR: 2, GBP: 2, CAD: 2,
  USDC: 6, USDT: 6,
});

export function exponentOf(currency) {
  const e = EXPONENTS[currency];
  if (e === undefined) throw new Error(`Devise inconnue : ${currency}. Ajoute-la à EXPONENTS avec son nombre de décimales.`);
  return e;
}

// money("5000", "XAF") ; money("12.50", "USD") ; money(5000n, "XAF", { minor: true })
export function money(amount, currency, { minor = false } = {}) {
  const exp = exponentOf(currency);
  if (minor) {
    const v = BigInt(amount);
    if (v < 0n) throw new Error('Montant négatif interdit');
    return Object.freeze({ minor: v, currency });
  }
  const s = String(amount).trim();
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new Error(`Montant invalide : "${s}" (attendu : chiffres, point décimal facultatif)`);
  const frac = m[2] || '';
  if (frac.length > exp) throw new Error(`${currency} accepte ${exp} décimale(s), reçu "${s}"`);
  return Object.freeze({ minor: BigInt(m[1] + frac.padEnd(exp, '0')), currency });
}

export function toDecimal(m) {
  const exp = exponentOf(m.currency), s = m.minor.toString().padStart(exp + 1, '0');
  return exp === 0 ? s : `${s.slice(0, -exp)}.${s.slice(-exp)}`;
}

const same = (a, b) => { if (a.currency !== b.currency) throw new Error(`Devises différentes : ${a.currency} / ${b.currency}`); };
export const add = (a, b) => (same(a, b), money(a.minor + b.minor, a.currency, { minor: true }));
export const sub = (a, b) => { same(a, b); if (b.minor > a.minor) throw new Error('Résultat négatif'); return money(a.minor - b.minor, a.currency, { minor: true }); };
export const equals = (a, b) => a.currency === b.currency && a.minor === b.minor;

// Répartition exacte : la somme des parts est toujours égale au total.
export function split(m, parts) {
  const weights = Array.isArray(parts) ? parts.map(BigInt) : Array(parts).fill(1n);
  const total = weights.reduce((s, w) => s + w, 0n);
  if (total <= 0n) throw new Error('Poids invalides');
  const shares = weights.map(w => (m.minor * w) / total);
  let rest = m.minor - shares.reduce((s, x) => s + x, 0n);
  for (let i = 0; rest > 0n; i = (i + 1) % shares.length, rest--) shares[i]++;
  return shares.map(v => money(v, m.currency, { minor: true }));
}

// Conversion avec un taux écrit en décimal ("655.957" = 1 EUR -> 655,957 XAF). Arrondi explicite.
export function convert(m, to, rate, rounding = 'half-up') {
  const r = /^(\d+)(?:\.(\d+))?$/.exec(String(rate));
  if (!r) throw new Error(`Taux invalide : ${rate}`);
  const num = BigInt(r[1] + (r[2] || '')), den = 10n ** BigInt((r[2] || '').length);
  const n = m.minor * num * 10n ** BigInt(exponentOf(to));
  const d = den * 10n ** BigInt(exponentOf(m.currency));
  let q = n / d;
  const rem = n % d;
  if (rem !== 0n && (rounding === 'up' || (rounding === 'half-up' && rem * 2n >= d))) q++;
  return money(q, to, { minor: true });
}

// Écart relatif en points de base (1 bp = 0,01 %) entre deux montants de même devise.
export function driftBps(expected, actual) {
  same(expected, actual);
  if (expected.minor === 0n) return actual.minor === 0n ? 0 : Infinity;
  const diff = actual.minor > expected.minor ? actual.minor - expected.minor : expected.minor - actual.minor;
  return Number((diff * 10000n) / expected.minor);
}

export const format = m => `${toDecimal(m)} ${m.currency}`;
