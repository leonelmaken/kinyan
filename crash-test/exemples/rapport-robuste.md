# Rapport de crash-test mobile money

Dialecte : generic — 2026-11-27

**9/9 scénarios réussis.** Perte simulée sur 9 commandes de 5 000 FCFA : **0 FCFA**.

| Résultat | Scénario | Ce qui s'est passé | Risque si ça échoue |
|---|---|---|---|
| réussi | Double clic simultané sur « Payer » | 1 débit(s), commande PAID | client débité deux fois |
| réussi | Réponse de l'opérateur perdue, le client réessaie | 1 débit(s), commande PAID | double débit après coupure réseau |
| réussi | Notification de paiement jamais reçue | opérateur : réussi, commande PAID | client débité sans être servi |
| réussi | Même notification reçue 20 fois en même temps | 1 livraison(s), commande PAID | livraison ou crédit en double |
| réussi | Fausse notification « réussi » (signature invalide) | opérateur : en attente, commande PENDING | livraison sans paiement |
| réussi | Notification signée « réussi » alors que l'opérateur dit « en attente » | opérateur : en attente, commande PENDING | livraison sans paiement (rejeu, fuite de clé) |
| réussi | Le montant réellement payé est de 50 FCFA au lieu de 5 000 | commande NEEDS_REVIEW | produit livré pour presque rien |
| réussi | Notification « échoué » reçue après un succès | opérateur : réussi, commande PAID | commande payée annulée par erreur |
| réussi | Le client valide après l'expiration côté appli | opérateur : réussi, commande NEEDS_REVIEW | client débité, commande expirée en silence |
| non testé | Jeton d'accès expiré pendant l'activité | sans objet pour ce dialecte | paiements impossibles jusqu'au redémarrage |

Aucune faille détectée sur ces scénarios.
