# Abonnements Stripe

`POST /api/webhooks/stripe` → `src/services/stripe.service.ts`. Aucune migration : les colonnes de `001_oauth_flexpaie.sql` suffisent.

## Principe

Un événement n'est qu'un signal. REM verrouille la ligne de l'entreprise, relit l'état actuel de l'abonnement chez Stripe, puis écrit cet état. Un doublon ou un événement en retard donne donc le même résultat.

Le compte Stripe est partagé avec d'autres produits. Un événement concerne REM si :

- checkout : `client_reference_id` est l'identifiant d'une entreprise **et** le prix est l'un des `STRIPE_PRICE_*` ;
- facture ou abonnement : l'identifiant d'abonnement est celui enregistré sur une entreprise.

- achat de jetons REM Finance : session `mode: payment` ou paiement portant `metadata.kind = rem_finance_credits`. Il suit un chemin séparé (`financeCreditOrders.service.ts`, voir `FINANCE-CREDITS.md`) et ne touche jamais à l'abonnement. À l'inverse, un événement d'abonnement ne donne jamais de jetons.

Tout le reste reçoit 200 et ne change rien.

## Effet par événement

| Événement | Effet |
|---|---|
| `checkout.session.completed` | Enregistre l'abonnement et ouvre l'accès (Pro pendant l'essai, sinon le plan acheté). Prix inconnu : rien. Variable `STRIPE_PRICE_*` absente : 500, Stripe renverra l'événement. |
| `invoice.paid`, `invoice.payment_failed`, `customer.subscription.updated` / `paused` / `resumed` | Applique l'état actuel (tableau suivant). |
| `customer.subscription.deleted` | Ferme l'accès, plan `entrée`, oublie l'abonnement. |

| État Stripe | Accès |
|---|---|
| `trialing`, `active` | Ouvert |
| `past_due` | Ouvert : délai de grâce pendant que Stripe réessaie la carte |
| `unpaid`, `paused`, `incomplete` | Fermé, abonnement gardé : un paiement rouvre l'accès |
| `canceled`, `incomplete_expired` | Fermé, abonnement oublié |

Ne sont jamais coupés par Stripe : les comptes `unlimited`, les entreprises premium sans abonnement Stripe, et celles dont une période FlexPaie est en cours.

## Contrôle de l'accès

Chaque requête vers `/api/sales`, `/api/resellers`, `/api/analytics` et `/api/products` vérifie l'accès de l'entreprise en base (`subscription.middleware.ts`). Accès fermé : `402` avec `code: SUBSCRIPTION_REQUIRED`, même si la session était déjà ouverte. La connexion, le profil de l'entreprise, la facturation et la suppression du compte restent joignables.

## Pas de double achat

`POST /api/stripe/checkout` est réservé au rôle `ADMIN` et répond `409` si l'abonnement enregistré est en cours (`ALREADY_SUBSCRIBED`) ou si un paiement récent attend son webhook (`ACTIVATION_PENDING`). Une page de paiement restée ouverte est fermée avant d'en créer une autre.

## Réglages Stripe à vérifier

- Événements du point de terminaison : `checkout.session.completed`, `invoice.paid`, `invoice.payment_failed`, `customer.subscription.updated`, `customer.subscription.deleted`. Pour les jetons, ajouter : `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `checkout.session.expired`, `charge.refunded`, `charge.dispute.created`, `charge.dispute.closed`.
- Billing > Revenue recovery > Retries : après le dernier échec, **annuler l'abonnement** (ou le marquer impayé). Avec « laisser en retard de paiement », l'accès ne se fermerait jamais.
- `STRIPE_PRICE_ENTREE`, `STRIPE_PRICE_STANDARD`, `STRIPE_PRICE_PRO` identiques aux prix écrits dans `Billing.vue` du frontend : un prix inconnu est maintenant refusé au checkout (400).
