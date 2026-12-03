# « Vérifie avant de livrer » sur Cloudflare (gratuit)

Le même outil que `apps/verifie`, hébergé sur Cloudflare Workers avec une base Cloudflare D1. Aucun serveur à entretenir, pas de carte bancaire.

## Ce qu'il y a

| Adresse | Rôle |
|---|---|
| `GET /` | page du commerçant |
| `POST /api/verifier` | vérification (code boutique obligatoire hors démo) |
| `POST /webhooks/notchpay` · `/webhooks/camerpay` | notifications signées, rejeu bloqué |
| `GET /api/stats` | compteurs des 30 derniers jours (jeton `STATS_TOKEN`) |
| `GET /api/sante` | surveillance |

## Déployer (une fois)

```bash
cd apps/cloudflare
npx wrangler login                      # Cloudflare s'ouvre dans le navigateur : autoriser
npx wrangler d1 create kinyan           # copier le database_id affiché dans wrangler.jsonc
npx wrangler secret put STATS_TOKEN     # un long mot de passe aléatoire, à remettre dans l'admin du site
npx wrangler deploy                     # crée aussi verifie.leonelmaken.com
```

Passer en réel (après validation du compte Notch Pay) :

```bash
npx wrangler secret put CODE_BOUTIQUE
npx wrangler secret put NOTCHPAY_PUBLIC_KEY
npx wrangler secret put NOTCHPAY_WEBHOOK_SECRET
# dans wrangler.jsonc : "FOURNISSEUR": "notchpay", puis
npx wrangler deploy
```

## Mode relevé (sans agrégateur, dès aujourd'hui)

Le commerçant n'a besoin que de son compte MTN MoMo. Le gérant télécharge le relevé PDF dans l'appli MoMo et l'importe sur la page ; la caisse vérifie ensuite l'**ID de transaction** que le client voit dans son SMS.

```bash
npx wrangler secret put CODE_GERANT      # pour importer le relevé
npx wrangler secret put CODE_BOUTIQUE    # pour vérifier à la caisse
npx wrangler deploy --var FOURNISSEUR:releve
```

- Le PDF est lu dans le navigateur (pdf.js, servi par le worker) : seules date, type, montant et ID sont envoyés. Ni noms ni numéros.
- Un ID d'argent **sorti** (achat, retrait) est refusé. Un ID absent du dernier relevé donne « attends » : il faut importer un relevé plus récent.
- Limite : le relevé est importé par le gérant, Kinyan ne peut pas prouver qu'il n'a pas été retouché. D'où un code gérant séparé du code caisse.

Adresse du webhook à donner à Notch Pay : `https://verifie.leonelmaken.com/webhooks/notchpay`

## Limites de l'offre gratuite (déc. 2026)

100 000 requêtes par jour, 10 ms de calcul par requête, base D1 de 500 Mo, 100 000 écritures et 5 millions de lectures par jour. Au-delà, les opérations échouent jusqu'à minuit UTC : l'outil répond alors « attends », jamais « livre ». L'admin de leonelmaken.com affiche l'usage et prévient avant la limite.
