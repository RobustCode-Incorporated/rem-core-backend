# Jetons REM Finance (RDC et Belgique)

REM Finance est facturé à l'usage, par jetons prépayés. Le coût des actions, les 20 jetons de bienvenue et la validité de 12 mois sont **les mêmes** en RDC et en Belgique ; seul le paiement change :

| Marché | Entreprises | Paiement |
|---|---|---|
| `CD` | RDC | FlexPaie, en USD ou en CDF |
| `EUR` | Belgique et entreprises facturées en euros | carte, Stripe Checkout en paiement unique |

REM ERP est le seul vendeur et tient le seul journal. Les autres entreprises utilisent REM Finance sans compteur : rien n'est débité.

## Qui est compté

`creditMarket()` (`src/services/financeCredits.service.ts`) donne le marché de l'entreprise, par la première règle vraie :

1. `companies.legal_country = 'BE'` → `EUR` ;
2. `companies.country`, normalisé (minuscules, sans accents ni ponctuation), désigne la RDC (`rdc`, `rd congo`, `drc`, `cd`, `cod`, `congo kinshasa`, `republique democratique du congo`, `democratic republic of the congo`, `democratic republic of congo`), ou `companies.currency = 'CDF'` → `CD` ;
3. `companies.country` désigne la Belgique → `EUR` ;
4. `companies.currency = 'EUR'` → `EUR` ;
5. sinon : pas comptée.

« Congo » seul (ou Congo-Brazzaville) n'est pas compté. À savoir : la règle 4 compte **toute** entreprise en euros, donc aussi une entreprise française.

Avoir un marché ne suffit pas : `isMetered()` décide si l'entreprise est comptée **en ce moment**.

| Marché | Comptée quand |
|---|---|
| `EUR` | l'achat par carte est ouvert **pour cette entreprise** (clés Stripe, prix, vendeur valide, règle de TVA qui lui convient). Rien à acheter : rien n'est compté. Une identité légale incomplète ne ferme pas l'achat. |
| `CD` | toujours, sauf si `FINANCE_DRC_METERING_PAUSED=true`. Ne dépend d'aucun réglage de l'euro. |

Tant qu'une entreprise n'est pas comptée :

- usage libre, jamais bloqué (ni 402 à la consommation, ni 402 au lien vers REM Finance) ;
- aucun jeton de bienvenue, aucun débit, aucune expiration inscrite ; un solde existant n'est pas touché ;
- une action débitée avant et qui échoue est quand même remboursée, et un paiement déjà lancé est quand même crédité (et facturé pour la carte) ;
- la page facturation annonce la gratuité, le solde conservé et les factures ; rien n'est en vente.

Quand le comptage commence ou reprend, il repart du solde existant, et les 20 jetons de bienvenue sont accordés s'ils ne l'ont jamais été. Ouvrir et fermer plusieurs fois ne les donne jamais deux fois.

À savoir :

- la validité de 12 mois continue de courir pendant une pause : un solde dont la date est passée expire à la reprise ;
- les règles de `FINANCE_INVOICE_SELLER` doivent se terminer par une règle sans condition : un client en euros qu'aucune règle ne couvre ne peut rien acheter, donc utilise REM Finance gratuitement ;
- une erreur de saisie dans les réglages de l'euro rend l'usage gratuit en euros au lieu de bloquer les clients ; elle est inscrite dans les journaux.

## Réglage « RDC ouverte et gratuite, Belgique fermée »

| Variable | Valeur |
|---|---|
| `FINANCE_DRC_METERING_PAUSED` (ERP) | `true` |
| `FINANCE_PACK_PRICES_EUR_TTC`, `FINANCE_INVOICE_SELLER` (ERP) | absentes |
| `ERP_SSO_SECRET` (ERP et `foa-api`) | la même valeur des deux côtés, déjà en place |
| `ERP_LINK_REQUIRED` (`foa-api`) | absente |
| `FINANCE_METER_SECRET` (ERP et `foa-api`) | facultative à ce stade. Absente de `foa-api` : REM Finance n'interroge pas l'ERP. Présente des deux côtés : tout reste gratuit, mais une action payante est refusée si l'ERP est injoignable. |

Commencer à compter la RDC, quand un vrai paiement FlexPaie a réussi : vérifier `FINANCE_METER_SECRET` des deux côtés, puis supprimer `FINANCE_DRC_METERING_PAUSED` (ou `false`) et redéployer l'ERP. Ouvrir la Belgique plus tard : événements Stripe, puis `FINANCE_INVOICE_SELLER` et `FINANCE_PACK_PRICES_EUR_TTC` ; le comptage suit de lui-même.

## Règles

- **Bienvenue** : 20 jetons offerts une seule fois par entreprise comptée, accordés à la première lecture du solde (référence unique `welcome:<id entreprise>`, donc jamais deux fois).
- **Validité** : 12 mois. Chaque achat repousse l'expiration de **tout** le solde à la date d'achat + 12 mois.
- **Expiration** : à la lecture suivante d'un solde expiré, une ligne `expire` de `-solde` est inscrite et le solde tombe à 0. Un achat retire d'abord les jetons déjà expirés (ils ne sont jamais ressuscités).
- **Épuisement, entreprises en euros** : la lecture de REM Finance reste ouverte à 0 jeton (`readableWhenExhausted: true`, et le lien ERP → REM Finance ne répond pas 402) ; seules les actions payantes sont refusées, avec un lien vers `https://erp.robust-code.com/billing?tab=finance&finance=credits_exhausted`.
- **Épuisement, RDC** (inchangé) : l'utilisateur est renvoyé vers `https://erp.robust-code.com/dashboard?finance=credits_exhausted` ; le tableau de bord affiche une bannière avec le bouton « Recharger mes jetons » (vers `/billing?tab=finance`). Le lien ERP → REM Finance (`POST /api/auth/finance-handoff`) répond 402 quand le solde d'une entreprise comptée est à 0.

## Grille tarifaire RDC

Paiement FlexPaie (mobile money ou carte), en USD ou en CDF. Base : 50 jetons par dollar (pack Découverte).

| Pack | USD | CDF | Jetons | Bonus |
|---|---:|---:|---:|---:|
| `decouverte` — Découverte | 1 $ | 2 500 FC | 50 | — |
| `mini` — Mini | 2 $ | 4 500 FC | 105 | +5 % |
| `essentiel` — Essentiel | 5 $ | 11 500 FC | 275 | +10 % |
| `pro` — Pro | 10 $ | 23 000 FC | 575 | +15 % |
| `business` — Business | 25 $ | 57 000 FC | 1 500 | +20 % |
| `entreprise` — Entreprise | 50 $ | 114 000 FC | 3 125 | +25 % |

La grille est une constante du code : `FINANCE_CREDIT_PACKS` dans `src/services/financePacks.ts`.

## Prix en euros

Les packs contiennent les mêmes jetons qu'en RDC. **Aucun prix en euros n'est écrit dans le code** : ils viennent de `FINANCE_PACK_PRICES_EUR_TTC`, un objet JSON « identifiant du pack → prix en euros, TVA comprise » :

```
{"<pack>": <euros TVA comprise>, ...}
```

- Un pack absent de l'objet n'est pas vendu.
- Une seule entrée invalide (pack inconnu, montant hors de 0,50 à 10 000 €, plus de deux décimales) ferme tout l'achat par carte et inscrit une erreur dans les journaux.
- L'achat est aussi fermé si `STRIPE_SECRET_KEY` ou `STRIPE_WEBHOOK_SECRET` manque, si `FINANCE_INVOICE_SELLER` est absent ou invalide, ou si aucune de ses règles ne s'applique au client (voir « Factures des achats par carte »).
- Achat fermé : les entreprises en euros ne sont pas comptées (voir « Qui est compté »), `packs: []`, `paymentEnabled: false`, aucun prix envoyé ni affiché, et le checkout répond `503` `CARD_NOT_AVAILABLE`.
- Le prix de la grille comprend la TVA. Ce que le client paie dépend du régime configuré : l'API envoie le montant réellement dû.
- Le bonus affiché est calculé sur les prix en euros, par rapport au plus petit pack en vente.

## Coût des actions REM Finance

| Action REM Finance | Jetons |
|---|---:|
| Document | 2 |
| Relevé bancaire | 5 |
| Ordre de paiement | 2 |
| Export de clôture | 5 |
| Rapport | 10 |

Le coût est envoyé par REM Finance dans `units` ; l'ERP ne le recalcule pas.

## Contrat de l'API interne (REM Finance → ERP)

Serveur à serveur, sans session utilisateur. Toutes les routes exigent l'en-tête :

```
Authorization: Bearer <FINANCE_METER_SECRET>
```

Si `FINANCE_METER_SECRET` est absent ou fait moins de 32 caractères, **toutes** les routes internes répondent `503 {"error":"FINANCE_METER_DISABLED"}`. Secret absent ou faux dans la requête : `401 {"error":"UNAUTHORIZED"}` (comparaison à temps constant).

### `GET /api/internal/finance-credits/:erpCompanyId`

- `200` `{"metered": boolean, "balance": integer, "expiresAt": ISO|null, "billingUrl": "https://erp.robust-code.com/billing?tab=finance", "exhaustedUrl": "https://erp.robust-code.com/dashboard?finance=credits_exhausted"}`
- `404` `{"error":"UNKNOWN_COMPANY"}`

Le champ `readableWhenExhausted` (booléen) vaut `true` pour une entreprise en euros : REM Finance laisse alors la lecture ouverte à 0 jeton. Un REM Finance qui ne le connaît pas l'ignore. Pour le marché `EUR`, `exhaustedUrl` mène à `/billing?tab=finance&finance=credits_exhausted`.

Entreprise non comptée : `metered` vaut `false` et `balance` peut valoir 0. Les URL sont construites à partir de `FRONTEND_URL` (par défaut `https://erp.robust-code.com`).

### `POST /api/internal/finance-credits/consume`

Corps : `{"erpCompanyId": uuid, "units": int 1..100, "action": string 1..40 caractères [a-z0-9._-], "idempotencyKey": string 8..100 caractères}`

- `200` `{"ok": true, "charged": int, "balance": int, "metered": bool}`
- `402` `{"ok": false, "error": "FINANCE_CREDITS_EXHAUSTED", "balance": int, "billingUrl": ..., "exhaustedUrl": ...}`
- `400` en cas de validation (`{"ok": false, "error": "INVALID_REQUEST"}`)
- `404` entreprise inconnue (`{"error":"UNKNOWN_COMPANY"}`)

Précisions :

- **Idempotent** : une clé déjà utilisée renvoie `200` avec le solde actuel et `charged: 0` (aucun nouveau débit).
- **Atomique** : la ligne de l'entreprise est verrouillée pendant la transaction, le débit est conditionnel (`finance_credits >= units`) et une contrainte interdit tout solde négatif, même sous appels parallèles.
- Entreprise non comptée : `200` avec `charged: 0`, `metered: false`, rien n'est écrit.
- Une clé déjà utilisée par **une autre entreprise** est refusée : `400 {"ok": false, "error": "IDEMPOTENCY_KEY_CONFLICT"}` (cas de validation, aucun débit). Utiliser des clés uniques (UUID par action).

### `POST /api/internal/finance-credits/refund`

Corps : `{"erpCompanyId", "idempotencyKey"}`

- `200` `{"ok": true, "refunded": int, "balance": int}` — `refunded` vaut 0 s'il n'y a rien à rendre (clé inconnue, clé d'une autre entreprise) ou si le remboursement a déjà eu lieu. Rend une seule fois le débit fait avec la même clé (référence `refund:<clé>`).
- `400` validation, `404` entreprise inconnue.

## Routes de la page facturation (session utilisateur)

- `GET /api/billing/finance-credits` : `metered`, `paused` (l'entreprise a un marché mais n'est pas comptée en ce moment), `balance`, `expiresAt`, `currency`, `packs`, `welcomeCredits`, `validityMonths`, `canPurchase` (administrateur), `paymentEnabled`, `history` (20 derniers mouvements).
- `POST /api/billing/finance-credits/checkout` `{pack, currency: USD|CDF, method: mobile|card, phone?}` — administrateur uniquement ; refusé (400) aux entreprises sans marché, et `409` `METERING_PAUSED` pendant la pause de la RDC. Ce qui suit vaut pour la RDC ; pour l'euro, voir « Achat par carte ». Crée une ligne `subscription_payments` avec `product = 'finance_credits'`, `plan = <pack>`, `credits`, `months = NULL`, et renvoie la même forme que le paiement d'abonnement (`reference`, `method`, `amount`, `currency`, `url` pour la carte).
- Suivi : `GET /api/billing/flexpaie/payments/:reference` (le même que pour l'abonnement). Retours carte : `FRONTEND_URL/billing?tab=finance&flexpaie=approved|cancelled|declined&ref=…`.
- À la confirmation FlexPaie (callback ou suivi), une ligne `purchase` de référence `pay:<référence>` crédite les jetons et l'expiration passe à maintenant + 12 mois. L'abonnement (`paid_until`, plan) n'est pas modifié.

## Achat par carte (euros)

1. `POST /api/billing/finance-credits/checkout` `{pack}` (administrateur). Le serveur enregistre la commande dans `finance_credit_orders` (entreprise, pack, jetons, montant, devise, et tout le contenu de la future facture), puis ouvre une session Stripe Checkout `mode: payment`, par carte, en euros. Le prix est envoyé en `price_data` : aucun produit n'est à créer dans Stripe. Seul l'identifiant du pack vient du navigateur.
2. Retour : `/billing?tab=finance&card=success|cancelled&order=…`. **La page de retour ne crédite rien** ; elle interroge `GET /api/billing/finance-credits/orders/:id` (limité à l'entreprise de l'utilisateur) jusqu'à la confirmation.
3. Le webhook signé crédite, seulement si `payment_status = paid`, une seule fois par commande (ligne verrouillée, référence unique dans le journal), et seulement si le montant, la devise, le pack et l'entreprise sont ceux de la commande enregistrée. Sinon la commande passe à `review`, rien n'est crédité et une erreur est inscrite : **un paiement `review` se règle à la main**.

| Événement | Effet sur la commande |
|---|---|
| `checkout.session.completed` | payé : crédite ; non payé : attend |
| `checkout.session.async_payment_succeeded` | crédite |
| `checkout.session.async_payment_failed` | `failed`, rien n'est crédité |
| `checkout.session.expired` | `expired` |
| `charge.refunded` | remboursement total : retire une fois les jetons non utilisés du pack |
| `charge.dispute.created` / `closed` | voir ci-dessous |

Un paiement de jetons ne touche jamais à l'abonnement, et un événement d'abonnement ne donne jamais de jetons (voir `STRIPE-ABONNEMENTS.md`).

### Remboursements et litiges

- **Remboursement total** (fait dans Stripe) : les jetons non utilisés de ce pack sont retirés, une seule fois (ligne `reversal`). Les jetons les plus anciens sont réputés dépensés les premiers. Le solde ne devient jamais négatif : les jetons déjà dépensés sont perdus pour REM.
- **Remboursement partiel** : aucun jeton n'est retiré ; un avoir du montant remboursé est émis.
- **Remboursement reçu avant le paiement** : le paiement qui arrive ensuite ne crédite rien.
- **Litige ouvert ou perdu** : les jetons non utilisés sont retirés ; **litige gagné** : ils sont rendus. L'état est relu chez Stripe. Les simples demandes d'information (`warning_*`) ne changent rien.
- La validité de 12 mois déjà prolongée par un achat remboursé n'est pas raccourcie.

## Factures des achats par carte

Le vendeur est l'**éditeur de REM**, pas l'entreprise cliente. Ces factures ont leurs propres tables (`finance_invoices`, `finance_invoice_counters`) et n'entrent ni dans les ventes, ni dans les compteurs, ni dans le registre des avoirs des clients. Code : `src/services/financeInvoices.service.ts`.

- **Émission** : dans la transaction qui crédite les jetons. Pas de jetons sans facture, pas de facture sans jetons.
- **Numéros** : `RF-000001` (factures) et `RFA-000001` (avoirs), deux suites sans trou. Une transaction annulée rend son numéro.
- **Contenu figé** à la commande, avant le paiement : vendeur, client, ligne, régime, montants. Un changement de réglage entre la commande et le paiement ne change pas la facture.
- **Avoir** : un remboursement Stripe, total ou partiel, émet un avoir du montant remboursé. Stripe envoie le cumul remboursé : un événement répété ou en désordre ne compte jamais deux fois, et la somme des avoirs d'un achat entièrement remboursé est exactement la facture.
- **Litige** : n'émet pas d'avoir à lui seul.
- **Entreprise supprimée** : les factures restent, avec l'identité figée du client.
- **À traiter à la main** : une commande `review` (aucune facture), et un remboursement que Stripe annule après coup (l'avoir reste émis).

### Vendeur et TVA : `FINANCE_INVOICE_SELLER`

Le code ne décide pas du droit : l'identité du vendeur et le régime de TVA viennent **uniquement** de cette variable, à faire valider par le comptable. Exemple à remplir (les textes entre `<` et `>` sont refusés s'ils restent tels quels) :

```json
{
  "name": "<dénomination légale>",
  "address": "<rue et numéro>",
  "postalCode": "<facultatif>",
  "city": "<ville>",
  "country": "CD",
  "rccm": "<n° RCCM>",
  "nif": "<n° impôt>",
  "idNat": "<facultatif>",
  "email": "<facultatif>",
  "timeZone": "Europe/Brussels",
  "taxRules": [
    { "customerCountry": "BE", "customerHasVatNumber": true, "regime": "reverse_charge",
      "customerPays": "listed_price_without_vat", "listedPriceVatRate": 21, "mention": "<mention légale>" },
    { "regime": "none", "customerPays": "listed_price", "mention": "<mention légale>" }
  ]
}
```

Autres champs : `enterpriseNumber`, `vatNumber`, `phone`. Il faut au moins un numéro parmi `rccm`, `nif`, `enterpriseNumber`, `vatNumber`. Un champ inconnu rend la variable invalide.

La **première** règle qui convient au client s'applique ; aucune règle : rien ne lui est vendu.

| Champ d'une règle | Valeurs |
|---|---|
| `customerCountry` | `BE`, `CD` ou `ZZ` (autre pays) ; absent : tous |
| `customerHasVatNumber` | `true` ou `false`, selon le n° de TVA de l'identité légale ; absent : tous |
| `regime` | `vat`, `reverse_charge` (exige `customerHasVatNumber: true`), `none` |
| `rate` | taux, pour `vat` seulement ; exige `vatNumber` du vendeur |
| `customerPays` | sans TVA seulement, obligatoire (tableau suivant) |
| `mention` | obligatoire sans TVA, imprimée telle quelle |

Ce que paie le client, pour un prix de grille P (la grille comprend la TVA) :

| Régime | Le client paie | Facture |
|---|---|---|
| `vat`, taux t | P | HT = P / (1 + t), TVA = P − HT |
| sans TVA, `listed_price` | P | total P, aucune TVA, mention |
| sans TVA, `listed_price_without_vat` et `listedPriceVatRate` t | P / (1 + t) | total P / (1 + t), aucune TVA, mention |

Le n° de TVA pris en compte est le n° belge de l'identité légale. Pour un client `ZZ`, REM n'enregistre qu'un « n° fiscal », qui ne compte pas comme n° de TVA. Aucun numéro n'est vérifié en ligne (VIES).

### Identité du client

Elle vient de « Identité légale et TVA ». Si elle est incomplète, le checkout répond `409` `IDENTITY_INCOMPLETE` avec les champs manquants, avant d'ouvrir le paiement, et la page des jetons ouvre le formulaire. `GET /api/billing/finance-credits` renvoie `missingIdentity` et `tax` (`regime`, `rate`, `mention`). Tant que l'identité manque et que le prix en dépend, aucun prix n'est envoyé.

### Consultation

Administrateur seulement, limité à son entreprise :

- `GET /api/billing/finance-credits/invoices` : factures, chacune avec ses avoirs ;
- `GET /api/billing/finance-credits/invoices/:id` : le document, facture ou avoir.

### Pas encore fait

- **E-mail** : la facture n'est pas envoyée, elle est disponible sur la page des jetons.
- **Peppol** : aucun envoi. Déjà enregistrés sous forme structurée : identité, adresse, pays, n° d'entreprise et de TVA des deux parties, ligne, régime, taux, base, TVA, total, devise, dates, numéro, et facture d'origine d'un avoir. Manqueraient notamment les identifiants Peppol des deux parties et les codes de catégorie et d'exonération de TVA.

## Relier une organisation créée dans REM Finance

Une organisation ouverte directement dans REM Finance n'a pas d'entreprise ERP, donc pas de compteur. REM Finance envoie l'utilisateur vers `FRONTEND_URL/finance-link?state=…`. Un administrateur de l'entreprise ERP confirme ; `POST /api/auth/finance-handoff` avec `linkState` renvoie alors une URL `/sso/erp/link#token=…`, dont le jeton signé porte l'état (`link_state`). REM Finance vérifie l'état et enregistre le lien. Voir l'ADR-009 de REM Finance.

## Jeton de liaison ERP → REM Finance

`POST /api/auth/finance-handoff` signe, dans `company` : `id`, `name`, et `country`, `currency`, `legal_country` tels qu'ils sont dans l'ERP (absents s'ils sont vides). REM Finance s'en sert pour choisir la comptabilité d'une nouvelle entreprise ; une version qui ne les connaît pas les ignore. `metered` dit si l'entreprise est comptée en ce moment.

## Données

- `finance_credit_ledger` : journal en ajout seul (`welcome`, `purchase`, `consume`, `refund`, `expire`, `adjust`, `reversal`), `reference` unique.
- `finance_credit_orders` : commandes par carte (`pending`, `paid`, `failed`, `expired`, `review`, `refunded`, `disputed`). Conservées si l'entreprise est supprimée.
- `finance_invoices`, `finance_invoice_counters` : factures et avoirs de l'éditeur. Jamais modifiés ; conservés si l'entreprise est supprimée (`company_id` devient NULL).
- `companies.finance_credits` est toujours égal à la somme du journal de l'entreprise : les deux sont écrits dans la même instruction ou la même transaction. `companies.finance_credits_expire_at` porte l'expiration.
- Vérification : `SELECT c.id, c.finance_credits, COALESCE(SUM(l.delta), 0) FROM companies c LEFT JOIN finance_credit_ledger l ON l.company_id = c.id GROUP BY c.id HAVING c.finance_credits <> COALESCE(SUM(l.delta), 0);` doit être vide.

## Variables d'environnement

| Variable | Où | Rôle |
|---|---|---|
| `FINANCE_METER_SECRET` | ERP (Vercel + Render) **et** REM Finance (`foa-api`) | Secret partagé, au moins 32 caractères (par exemple `openssl rand -hex 32`). Différent de `JWT_SECRET` et de `ERP_SSO_SECRET`. |
| `FINANCE_DRC_METERING_PAUSED` | ERP (Vercel + Render) | `true` : la RDC n'est pas comptée. Absente, vide ou `false` : comptée. Toute autre valeur est ignorée, avec une erreur dans les journaux. |
| `FINANCE_PACK_PRICES_EUR_TTC` | ERP (Vercel + Render) | Prix des packs en euros, TVA comprise. Absent : pas d'achat par carte. |
| `FINANCE_INVOICE_SELLER` | ERP (Vercel + Render) | Vendeur et règles de TVA des factures de jetons (JSON). Absent ou invalide : pas d'achat par carte. |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | ERP | Déjà utilisées par l'abonnement. |
| `ERP_SSO_SECRET` | ERP et REM Finance | Déjà utilisée ; signe aussi la liaison. |
| `FRONTEND_URL`, `FINANCE_URL` | ERP | Déjà en place ; bases des liens. |

## Événements Stripe à ajouter

Sur le point de terminaison existant `/api/webhooks/stripe`, en plus de ceux de l'abonnement : `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `checkout.session.expired`, `charge.refunded`, `charge.dispute.created`, `charge.dispute.closed`. (`checkout.session.completed` est déjà requis.)

## Ordre de mise en production

1. Appliquer `migrations/002_finance_credits.sql` sur la base de production, **après la 004** (la 005 est déjà en place ; l'ordre entre elles est sans importance) (additive et rejouable).
2. Déployer le backend ERP, puis le frontend ERP.
3. RDC : si FlexPaie ne fonctionne pas encore, définir `FINANCE_DRC_METERING_PAUSED=true` **avant** le déploiement de l'étape 2.
4. Définir `FINANCE_METER_SECRET` sur l'ERP et sur `foa-api`. L'ordre avec l'euro n'a plus d'importance : rien n'est compté en euros tant que rien n'est en vente.
5. Déployer REM Finance.
6. En dernier, quand la liaison a été vérifiée : `ERP_LINK_REQUIRED=true` sur REM Finance.

Belgique, quand elle ouvre : ajouter les événements Stripe, puis définir `FINANCE_INVOICE_SELLER` (validé par le comptable) et `FINANCE_PACK_PRICES_EUR_TTC`, et vérifier un achat, sa facture, et son avoir après remboursement. `ERP_LINK_REQUIRED` ne s'active qu'après cette ouverture.
