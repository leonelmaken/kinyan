# Crash-test « secours et double débit »

1000 paiements de 5000 XAF, mêmes pannes pour les deux intégrations (graine 7).
Hypothèses : principal lent 12 %, client qui valide quand même 35 %, refus net 3 %, secours qui aboutit 92 %.

| | Intégration naïve (bascule après 15 s) | Avec Kinyan |
|---|---|---|
| Ventes encaissées | 994 | 994 |
| Clients débités deux fois | **40** | 0 |
| Doublons repérés et listés à rembourser | 0 | 0 |
| Argent pris en trop, non vu | **200000 XAF** | 0 XAF |
| Paiements mis en attente au lieu de basculer | 0 | 117 |

Ce que ça veut dire : l'intégration naïve encaisse deux fois sans le savoir, et le client mécontent appelle, conteste ou part.
Kinyan attend que la première demande soit vraiment morte avant de basculer, ne livre qu'une fois, et sort la liste exacte à rembourser.
Le prix : quelques clients attendent un peu plus avant la bascule.
