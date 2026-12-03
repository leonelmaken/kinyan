# Crash-test mobile money

Un faux fournisseur mobile money qui reproduit ce qui casse dans la vraie vie, et 10 scénarios qui attaquent ton appli. Résultat : un verdict par scénario, la perte simulée en FCFA, un badge et un code de sortie pour la CI. Node 18+, aucune dépendance.

**Dialecte CamPay** : le simulateur imite l'API CamPay. Une appli intégrée à CamPay se teste **sans modifier son code**, en changeant seulement l'adresse de l'API et les identifiants en mode test.

Pourquoi : les assistants IA (et les humains) écrivent du code de paiement qui marche en démo et casse sous la concurrence ou les pannes réseau. Relire le code ne suffit pas à voir ces failles. Les provoquer, si.

## Résultats sur les applis d'exemple

| Appli | Score | Perte simulée |
|---|---|---|
| Intégration CamPay naïve (`exemples/campay-naif.mjs`) | 1/10 | 134 950 FCFA |
| Intégration CamPay robuste (`exemples/campay-robuste.mjs`) | **10/10** | 0 FCFA |
| Appli générique naïve | 1/9 | 129 950 FCFA |
| Appli générique robuste | **9/9** | 0 FCFA |

L'intégration naïve reproduit des erreurs réellement rencontrées : notification crue sans vérifier la signature, pas de référence externe, jeton jamais renouvelé, « en attente = échec ».

## Essayer en 30 secondes

```bash
cd tools/chaos
PORT=4020 node exemples/marchand-naif.mjs &      # appli volontairement mal écrite
PORT=4021 node exemples/marchand-robuste.mjs &   # appli qui applique les 7 règles
node chaos.mjs exemples/chaos.naif.json          # → 1/9, 129 950 FCFA perdus
node chaos.mjs exemples/chaos.robuste.json       # → 9/9, 0 FCFA

# Dialecte CamPay
PORT=4030 node exemples/campay-naif.mjs &
PORT=4031 node exemples/campay-robuste.mjs &
node chaos.mjs exemples/chaos.campay-naif.json      # → 1/10
node chaos.mjs exemples/chaos.campay-robuste.json   # → 10/10 + badge
```

## Les 9 scénarios

| Scénario | Ce qui est simulé |
|---|---|
| Double clic | Deux demandes de paiement simultanées pour la même commande |
| Réponse perdue | L'opérateur reçoit la demande mais la réponse se perd ; le client réessaie |
| Notification perdue | Le paiement réussit, la notification n'arrive jamais |
| Notification ×20 | La même notification arrive 20 fois en même temps |
| Fausse signature | Un tiers envoie « réussi » avec une signature invalide |
| Notification menteuse | Message signé « réussi » alors que l'opérateur dit « en attente » |
| Montant différent | 50 FCFA payés au lieu de 5 000 |
| Échec après succès | Une notification « échoué » arrive après un succès |
| Succès tardif | Le client valide après l'expiration côté appli |
| Jeton expiré (CamPay) | Le jeton d'accès expire pendant que l'appli tourne |

Hypothèse : dans les scénarios de double débit, le client valide chaque demande reçue sur son téléphone.

## Brancher une appli CamPay existante (sans changer son code)

1. En mode test, configure ton appli avec : URL CamPay = `http://localhost:4010`, utilisateur `app_user`, mot de passe `app_pass`, clé webhook `campay_webhook_key`.
2. Copie `exemples/chaos.campay-robuste.json` et indique l'URL de ton webhook (`provider.webhookUrl`) et tes routes de test (ci-dessous).
3. `node chaos.mjs ton-fichier.json` → rapport + badge `crash-test paiements 10/10` à mettre dans ton README.
4. En CI : `exemples/github-action.yml` bloque une pull request qui casse les paiements.

Ce que le dialecte CamPay imite (vérifié sur des SDK publics, novembre 2026) : `POST /api/token/` → `{ token, expires_in }` ; en-tête `Authorization: Token <jeton>` ; `POST /api/collect/` avec `amount` (texte), `currency`, `from` (`2376XXXXXXXX`), `description`, `external_reference` → `{ reference, ussd_code, operator }` ; `GET /api/transaction/{reference}/` → `reference, external_reference, status, amount, currency, operator, code, operator_reference` ; statuts `PENDING`, `SUCCESSFUL`, `FAILED` ; erreur `ER101` pour un numéro invalide ; notification par `GET` sur l'URL configurée, avec les mêmes champs et un paramètre `signature`.

**À confirmer sur la documentation officielle CamPay** (simulé ici avec l'hypothèse la plus prudente) : la signature est un JWT HS256 signé avec la clé webhook de l'application ; CamPay ne refuse pas une `external_reference` déjà utilisée (le simulateur l'accepte, donc ton appli doit se protéger seule) ; la forme exacte de l'historique des transactions (`POST /api/history/`).

## Brancher une autre appli (format générique)

1. **En mode test, fais pointer ton adaptateur de paiement vers le simulateur** (`http://localhost:4010`). C'est simple si ton code passe par une interface `PaymentProvider` : ajoute une implémentation `ChaosProvider` qui parle l'API du simulateur (ci-dessous).
2. **Expose 2 à 4 routes de test** (désactivées en production) :
   - `GET /orders/{orderId}` → `{ "status": "..." }` (obligatoire)
   - `POST` qui lance ton job de rapprochement (recommandé)
   - `POST` qui lance ton job d'expiration (optionnel)
   - `GET` qui renvoie `{ "count": n }`, le nombre de livraisons ou crédits déclenchés pour la commande (recommandé, seul moyen de voir un double effet)
3. Copie `exemples/chaos.robuste.json`, remplace les URL, lance `node chaos.mjs ton-fichier.json`. Code de sortie 1 en cas d'échec : utilisable en CI.

## API du simulateur

| Requête | Réponse |
|---|---|
| `POST /v1/collect` en-tête `x-api-key`, corps `{ amount, currency, phone, external_reference, callback_url }` | `202 { reference, status: "PENDING", ... }` ; `409 DUPLICATE_REFERENCE` si `external_reference` déjà vu |
| `GET /v1/transactions/{reference}` | `{ reference, external_reference, amount, currency, phone, status }` |
| `GET /v1/transactions?external_reference=...` | idem, ou `404` |
| Notification | `POST callback_url`, en-tête `x-signature` = HMAC-SHA256 hexadécimal du corps brut avec le secret |

Statuts : `PENDING`, `SUCCESSFUL`, `FAILED`. Montants : entiers. Numéros : `2376XXXXXXXX`.

## Limites (à connaître avant d'en parler)

- Dialectes disponibles : CamPay et générique. Notch Pay et MTN MoMo sont les prochains. Pour un autre fournisseur, ta logique se teste via un adaptateur vers le format générique.
- Le dialecte CamPay est construit à partir de SDK publics, pas d'un accès à CamPay : les points « à confirmer » ci-dessus doivent être validés sur un compte de démo avant de s'y fier à 100 %.
- Les versements (payouts) ne sont pas encore simulés.
- 9/9 ne prouve pas l'absence de bug ; 1 échec prouve qu'il y en a un.

## Secours et double débit

`node crash-test/basculement.mjs [nombre] [graine]` rejoue les mêmes paiements avec une bascule naïve vers le PSP de secours et avec Kinyan, puis écrit `rapport-basculement.md`.
