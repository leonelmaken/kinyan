<p><img src="marque/kinyan-logo.svg" alt="Kinyan" height="56"></p>

# Kinyan — le langage commun des paiements

> En hébreu, *kinyan* (קִנְיָן) est le geste qui rend un échange définitif. Kinyan prouve qu'un paiement est vraiment arrivé avant que tu livres.

Kinyan est une bibliothèque open source (Node 18+, **zéro dépendance**) qui s'installe **dans ton appli**. Elle ne touche jamais l'argent, n'oriente aucun paiement et ne règle rien : tu gardes tes propres contrats et identifiants chez chaque fournisseur. Elle ne te met donc pas dans le flux de paiement, la position qui fait de toi un prestataire régulé (COBAC en zone CEMAC, et ailleurs).

## Vérifie avant de livrer (outil gratuit pour les commerçants)

Le client montre une capture « Paiement réussi » ou un SMS. **Ce n'est pas une preuve** : ça se fabrique en 30 secondes.
L'outil demande directement à TON compte (CamPay, Notch Pay…) si l'argent est arrivé, et répond en gros :

| Réponse | Quand |
|---|---|
| ✅ **Tu peux livrer** | l'argent est sur ton compte, au bon montant, et ce reçu n'a jamais servi |
| ⏳ **Attends** | le client n'a pas encore validé, ou le service ne répond pas |
| ⛔ **Ne livre pas** | référence inconnue, paiement échoué, montant trop petit, reçu trop vieux ou **déjà utilisé** |

```bash
npm install @leonelmaken/kinyan                               # dans ton projet
# ou, pour essayer l'outil tout de suite :
git clone https://github.com/leonelmaken/kinyan && cd kinyan
node apps/verifie/server.mjs                     # mode démo, sans compte ni clé
cp apps/verifie/.env.example apps/verifie/.env   # puis remplis FOURNISSEUR et tes clés
node --env-file=apps/verifie/.env apps/verifie/server.mjs
```

Dans ton code :

```js
import { createVerifier, notchpayProvider } from '@leonelmaken/kinyan';
const verifier = createVerifier({ provider: notchpayProvider({ publicKey: process.env.NOTCHPAY_PUBLIC_KEY }) });
const r = await verifier.check({ reference: 'MP261201.1530.A12345', expectedAmount: 5000 });
if (r.verdict === 'LIVRER') { /* donner la marchandise */ }
```

Statuts intermédiaires (v0.3) :
- **Attente sans fin** : si le client ne valide pas son code, l'outil dit « attends » pendant 15 min (`pendingTimeoutMinutes`), puis « ne livre pas ». Sans date côté fournisseur, le délai part de la première vérification.
- **Raison précise** : `statut` vaut `EXPIRE`, `ANNULE`, `ECHEC`, `ABANDON`, `INCONNU`, `EN_ATTENTE` ou `PAYE`, avec un message clair pour le commerçant.
- **Succès tardif** : si l'argent arrive après un refus, la vérification suivante dit « livrer » avec une `alerte` (« rappelle le client »).

Garanties : en cas de panne, jamais « livrer » ; un même reçu ne sert qu'une fois, même tapé autrement (`mp-12 34` = `MP1234`) ou à deux caisses en même temps.
Plusieurs caisses ou serveurs : `sqlStore({ query })` avec ta connexion PostgreSQL (`pg`). La base elle-même garantit qu'un reçu ne sert qu'une fois.

**Testé en bac à sable (déc. 2026) :**
- **CamPay (demo.campay.net)** : la lecture `GET /api/transaction/{ref}/` fonctionne ; une référence inconnue (403 « Invalid transaction reference ») est traitée comme introuvable. ⚠️ Le bac à sable CamPay renvoie toujours un montant `0.00`, même pour un paiement réussi (CamPay : « le demo est juste pour les tests »). Kinyan refuse alors de dire « livrer » : c'est voulu (fail-closed). En compte Live, le vrai montant est renvoyé.
- **Notch Pay (clés `pk_test…`)** : la vérification se fait avec la référence Notch (`trx.test_…`), pas avec ta référence marchande.
- Pas encore confirmé : le comportement en compte **Live** sur un vrai paiement.

## Plusieurs PSP sans payer deux fois (v0.4)

Quand le PSP principal tarde, basculer vers le secours peut faire payer le client deux fois : sa première demande reste valable sur son téléphone. Kinyan refuse la bascule tant que la tentative précédente n'est pas **prouvée morte** (échec, expirée après relecture, ou jamais envoyée), livre **une seule fois** par intention, et liste les paiements en trop à rembourser, y compris le succès tardif chez le principal après bascule.

```js
import { createIntent, attempt, refreshIntent, reconcileFloat, routePayout, money } from '@leonelmaken/kinyan';
const intent = createIntent({ amount: money('5000', 'XAF'), debitParty: [{ key: 'msisdn', value: '2376…' }] });
await attempt(intent, camerpay);                    // principal
const r = await attempt(intent, mycoolpay);          // refusé : la tentative CamerPay est encore ouverte
const s = await refreshIntent(intent, { camerpay, mycoolpay });
if (s.effect === 'FULFIL') livrer();                 // une seule fois
for (const d of s.doublons) rembourser(d);           // double paiement détecté

// Chaque jour : le total des wallets est-il couvert par l'argent réellement détenu chez tes PSP ?
reconcileFloat({ wallets, psps: [{ name: 'camerpay', balance }, { name: 'mycoolpay', balance }] });
routePayout(money('25000', 'XAF'), psps);           // retrait depuis le PSP qui a la liquidité, sans transfert manuel
```

Kinyan calcule et propose ; il ne déplace jamais l'argent lui-même.

## Le problème (2026)

| Difficulté | Ce qui se passe | Ce que fait Kinyan |
|---|---|---|
| Fragmentation | 178 services de mobile money dans 54 pays, chacun avec son API | Un seul modèle de paiement, **aligné sur le standard GSMA Mobile Money API** ; un traducteur par fournisseur |
| Réponse perdue | Timeout : a-t-on débité le client ? On relance et on débite deux fois | Identifiant client créé avant l'appel (= `X-CorrelationID` GSMA), état `UNKNOWN`, récupération via `/responses/{id}` |
| Notifications | Perdues, en double, fausses, en retard | Signature vérifiée (refus si la clé manque), statut toujours relu, effet une seule fois, succès tardif → revue humaine |
| Règlement multi-devises | Payé en XAF, réglé net de frais en USD, en EUR ou en **USDC sous le mobile money** | Registre à **trois montants** (demandé, confirmé, réglé) et rapprochement automatique : écarts de change, frais, règlements manquants ou fantômes |
| Agents IA qui paient | Un agent IA utilise les identifiants d'un humain sans limite | **Mandats** : plafond par paiement et par jour, liste de bénéficiaires, validation humaine au-delà d'un seuil, clé d'idempotence obligatoire, piste d'audit |
| Nouveaux rails (GIMACPAY, PI-SPI…) | Encore un format à intégrer | Même modèle : un traducteur de plus, prouvé par le crash-test |

## Ce qu'il y a dedans

| Module | Rôle |
|---|---|
| `src/money.mjs` | Argent exact en entiers (XAF/XOF 0 décimale, USD/EUR 2, USDC/USDT 6), répartition exacte, conversion à arrondi explicite |
| `src/payment.mjs` | Modèle de paiement aligné GSMA, machine à états stricte, effet métier unique |
| `src/ledger.mjs` | Registre à trois montants, rapprochement, totaux par devise |
| `src/mandate.mjs` | Mandats de paiement pour agents IA |
| `src/adapters/gsma.mjs` | Traducteur pour **tout fournisseur conforme GSMA** |
| `src/adapters/campay.mjs` | Traducteur CamPay (Cameroun) |
| `src/adapters/camerpay.mjs` | Traducteur CamerPay, écrit d'après le SDK officiel (**pas encore testé sur un vrai compte**) |
| `src/orchestrator.mjs` | Plusieurs PSP pour un paiement (principal + secours) sans double débit, doublons repérés et listés à rembourser |
| `src/sqlstore.mjs` | Registre en base (PostgreSQL) : un reçu ne sert qu'une fois même avec plusieurs caisses ou serveurs ; journal des webhooks |
| `src/webhooks.mjs` | Notification signée, rejeu bloqué, corps jamais cru (on relit le statut) |
| `src/http.mjs` | Client HTTP commun à tous les traducteurs |
| `src/treasury.mjs` | Total des wallets contre soldes réels des PSP, choix du PSP qui paie un retrait, plan de rééquilibrage |
| `src/adapters/notchpay.mjs` | Traducteur Notch Pay (signature `X-Notch-Signature` vérifiée) |
| `src/verify.mjs` | Vérificateur « livrer / attendre / ne pas livrer », registre anti-réutilisation des reçus |
| `apps/verifie/` | Petite page web prête à l'emploi pour le commerçant (sur ta machine) |
| `apps/cloudflare/` | La même page en ligne, gratuite, sur Cloudflare Workers + D1, avec webhooks et compteurs |
| `src/statement.mjs` | Vérifier **sans agrégateur** : lit le relevé PDF MTN MoMo du commerçant (ID de transaction, montant, sens) |
| `src/recognize.mjs` | Reconnaît seul le modèle de relevé et contrôle qu'il n'a pas été retouché (chaîne des soldes, en-tête, ordre des ID, fichier d'origine). Refuse les scans et les documents inconnus |
| `src/ai.mjs` | IA (Cloudflare Workers AI, gratuite) : propose le modèle d'un relevé inconnu à partir des seuls titres de colonnes, et comprend un ID dicté. Elle ne décide jamais d'un paiement |
| `apps/woocommerce/kinyan-mobile-money/` | Extension WooCommerce (prête pour WordPress.org, FR/EN) : le client colle l'ID de son SMS, la commande se valide seule, revérifie, annule après le délai, freine les ID au hasard |
| `src/sms.mjs` | Temps réel : lit les SMS « Vous avez reçu… » de MTN MoMo et Orange Money transmis par le téléphone du commerçant. « Payé » seulement sous un plafond ; le relevé confirme ou contredit |
| `src/statement-csv.mjs` | Relevés CSV : Wise, PayPal, banques, Orange Money. Colonnes reconnues par leur nom (anglais/français), toutes devises |
| `crash-test/` | Simulateur de pannes : 10 scénarios, perte chiffrée, badge, mode CI |

## En 20 lignes

```js
import { money, createPayment, gsmaProvider, reconcile, createMandate, authorize } from '@leonelmaken/kinyan';

const provider = gsmaProvider({ baseUrl: process.env.MMAPI_URL, headers: { Authorization: `Bearer ${process.env.MMAPI_TOKEN}` } });

const p = createPayment({ type: 'merchantpay', amount: money('5000', 'XAF'),
  debitParty: [{ key: 'msisdn', value: '237677777777' }], creditParty: [{ key: 'walletid', value: 'BOUTIQUE' }] });
await db.save(p);                         // enregistrer AVANT l'appel : p.id est la clé anti-doublon
await provider.initiate(p);               // PENDING, PAID, FAILED… ou UNKNOWN si le réseau a coupé

// Notification reçue, ou job de rapprochement : on relit toujours le statut chez le fournisseur.
const { effect } = await provider.refresh(p);
if (effect === 'FULFIL') await livrer(p); // garanti une seule fois

// Agent IA : il ne paie que dans son mandat.
const m = createMandate({ agentId: 'compta-ia', currency: 'XAF', maxPerPayment: '50000', maxPerDay: '100000',
  humanApprovalAbove: '20000', allowedCounterparties: ['ENEO'], expiresAt: '2026-12-31', purpose: 'factures' });
authorize(m, { amount: money('30000', 'XAF'), counterparty: 'ENEO', type: 'billpay', idempotencyKey: 'f-12' }, { spentToday: money('0', 'XAF') });
// → { decision: 'NEEDS_HUMAN', reasons: ['au-dessus du seuil de validation humaine'] }
```

## Preuves

- `npm test` : 47 tests (+1 sur un vrai PostgreSQL si PGlite est installé), dont un fournisseur GSMA simulé (réponse perdue puis nouvel essai = **1 seul débit**) et CamPay sur le crash-test (jeton expiré, réponse perdue, signature).
- `crash-test/basculement.mjs` : 1 000 paiements avec PSP principal + secours. Bascule naïve après 15 s : **40 clients débités deux fois, 200 000 FCFA pris en trop sans le voir**. Avec Kinyan : 0 (hypothèses écrites dans le rapport, à remplacer par tes chiffres).
- `crash-test/` : intégration CamPay naïve **1/10, 134 950 FCFA perdus** ; intégration robuste **10/10, 0 FCFA**.

## Limites connues

- Lecture des statuts : jusqu'à la v0.3, un statut « unsuccessful », « incomplete » ou « unpaid » était lu comme payé (recherche de sous-chaîne). Corrigé en v0.4 : « payé » seulement sur un mot exact connu, tout mot inconnu reste « en attente ». **Mets à jour.**
- CamerPay : la signature des webhooks ne contient ni date ni identifiant d'événement, donc un vieux webhook peut être rejoué. Kinyan relit toujours le statut avant d'agir.
- CamPay : le format de la signature des notifications, le refus des doublons de référence et la forme de l'historique ne sont pas documentés publiquement. Le traducteur prend l'hypothèse la plus prudente ; **à confirmer sur un compte démo**.
- GSMA : écrit d'après la spécification 1.2. Chaque fournisseur peut avoir des variantes (authentification, chemins) : `paths` et `headers` sont configurables.
- Kinyan ne donne aucun avis juridique et ne remplace ni l'agrément ni le KYC.

## Feuille de route

Test sur compte Live (Notch Pay) · recherche par référence opérateur (celle du SMS du client) · traducteur My-CoolPay · traducteurs MTN MoMo, M-Pesa, Wave et PI-SPI (API Business) · dialecte GSMA du crash-test · import des relevés fournisseurs (CSV) dans le registre · skill pour assistants IA (issu de `fintech-cemac`).

Licence MIT — Leonel Maken
