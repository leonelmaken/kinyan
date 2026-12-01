// Affiche la réponse brute de CamPay pour une référence (sans afficher les clés).
// node --env-file=apps/verifie/.env apps/verifie/voir-transaction.mjs <référence>
const c = v => String(v || '').replace(/\s+#.*$/, '').trim();
const base = c(process.env.CAMPAY_URL) || 'https://demo.campay.net';
const t = await (await fetch(`${base}/api/token/`, { method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ username: c(process.env.CAMPAY_USERNAME), password: c(process.env.CAMPAY_PASSWORD) }) })).json();
const r = await fetch(`${base}/api/transaction/${process.argv[2]}/`, { headers: { authorization: `Token ${t.token}` } });
console.log(r.status, JSON.stringify(await r.json(), null, 2));
