# Rapport de crash-test mobile money

Dialecte : generic — 2026-11-27

**1/9 scénarios réussis.** Perte simulée sur 9 commandes de 5 000 FCFA : **129 950 FCFA**.

| Résultat | Scénario | Ce qui s'est passé | Risque si ça échoue |
|---|---|---|---|
| **échec** | Double clic simultané sur « Payer » | 2 débit(s), commande PAID | client débité deux fois |
| **échec** | Réponse de l'opérateur perdue, le client réessaie | 2 débit(s), commande PAID | double débit après coupure réseau |
| **échec** | Notification de paiement jamais reçue | opérateur : réussi, commande EXPIRED | client débité sans être servi |
| **échec** | Même notification reçue 20 fois en même temps | 20 livraison(s), commande PAID | livraison ou crédit en double |
| **échec** | Fausse notification « réussi » (signature invalide) | opérateur : en attente, commande PAID | livraison sans paiement |
| **échec** | Notification signée « réussi » alors que l'opérateur dit « en attente » | opérateur : en attente, commande PAID | livraison sans paiement (rejeu, fuite de clé) |
| **échec** | Le montant réellement payé est de 50 FCFA au lieu de 5 000 | commande PAID | produit livré pour presque rien |
| **échec** | Notification « échoué » reçue après un succès | opérateur : réussi, commande FAILED | commande payée annulée par erreur |
| non testé | Jeton d'accès expiré pendant l'activité | sans objet pour ce dialecte | paiements impossibles jusqu'au redémarrage |
| réussi | Le client valide après l'expiration côté appli | opérateur : réussi, commande PAID | client débité, commande expirée en silence |

Corrections : voir `references/core/concurrence-et-incertitude.md` et `references/core/idempotence.md`.
