=== Kinyan – Mobile Money vérifié ===
Contributors: leonelmaken
Tags: mobile money, momo, orange money, cameroun, paiement
Requires at least: 6.4
Tested up to: 7.1
Requires PHP: 7.4
WC requires at least: 8.0
WC tested up to: 11.3
Stable tag: 0.1.0
License: MIT

Paiement MTN MoMo et Orange Money vérifié : la commande se valide seule quand l'argent est vraiment arrivé. Jamais sur une capture d'écran.

== Description ==

Le client paie avec son téléphone, colle l'ID de transaction de son SMS, et Kinyan vérifie sur le compte du commerçant que l'argent est bien arrivé, au bon montant, et que cet ID n'a jamais servi.

* Payé : la commande passe en « En cours » automatiquement.
* Pas encore arrivé : la commande attend, revérifiée toutes les 5 minutes pendant 1 heure.
* Refusé (mauvais montant, ID déjà utilisé, argent sorti) : la commande n'est pas validée et le client voit pourquoi.

Kinyan ne reçoit, ne garde et ne déplace jamais d'argent. Il lit le compte du commerçant (relevé ou SMS de l'opérateur) pour dire si un paiement est arrivé.

Fonctionne avec la caisse classique et la caisse en blocs. Compatible avec le stockage des commandes HPOS.

== Installation ==

1. Crée gratuitement l'espace de ta boutique sur https://verifie.leonelmaken.com (lien + code gérant + code boutique).
2. Dans ton espace, active le temps réel par SMS pour une validation en quelques secondes.
3. Installe l'extension, puis WooCommerce > Réglages > Paiements > Mobile Money vérifié (Kinyan).
4. Renseigne tes numéros MoMo / Orange Money, le lien de ton espace et ton code boutique.
5. La devise de la boutique doit être le franc CFA (XAF ou XOF).

== Frequently Asked Questions ==

= Le code boutique est-il visible par mes clients ? =
Non. Il reste sur ton serveur WordPress ; seul ton serveur parle à Kinyan.

= Que se passe-t-il si Kinyan ne répond pas ? =
La commande reste en attente et n'est jamais validée sans confirmation. Elle est revérifiée automatiquement.

== Changelog ==

= 0.1.0 =
* Première version : caisse classique et en blocs, revérification automatique, bouton « Revérifier » dans la commande.
