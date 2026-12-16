# Jetons REM Finance (entreprises en RDC)

REM Finance est facturé à l'usage, par jetons prépayés, **uniquement pour les entreprises établies en RDC**. Les autres entreprises utilisent REM Finance sans compteur : rien n'est débité.

## Qui est compté

Une entreprise est comptée (« metered ») quand :

- `companies.country`, normalisé (minuscules, sans accents ni ponctuation), vaut l'un de : `rdc`, `rd congo`, `drc`, `cd`, `cod`, `congo kinshasa`, `republique democratique du congo`, `democratic republic of the congo`, `democratic republic of congo` ;
- **ou** `companies.currency = 'CDF'`.

« Congo » seul (ou Congo-Brazzaville) n'est pas compté.

## Règles

- **Bienvenue** : 20 jetons offerts une seule fois par entreprise comptée, accordés à la première lecture du solde (référence unique `welcome:<id entreprise>`, donc jamais deux fois).
- **Validité** : 12 mois. Chaque achat repousse l'expiration de **tout** le solde à la date d'achat + 12 mois.
- **Expiration** : à la lecture suivante d'un solde expiré, une ligne `expire` de `-solde` est inscrite et le solde tombe à 0. Un achat retire d'abord les jetons déjà expirés (ils ne sont jamais ressuscités).
- **Épuisement** : l'utilisateur est renvoyé vers `https://erp.robust-code.com/dashboard?finance=credits_exhausted` ; le tableau de bord affiche une bannière avec le bouton « Recharger mes jetons » (vers `/billing?tab=finance`). Le lien ERP → REM Finance (`POST /api/auth/finance-handoff`) répond 402 quand le solde d'une entreprise comptée est à 0.

## Grille tarifaire

Paiement FlexPaie (mobile money ou carte), en USD ou en CDF. Base : 50 jetons par dollar (pack Découverte).

| Pack | USD | CDF | Jetons | Bonus |
|---|---:|---:|---:|---:|
| `decouverte` — Découverte | 1 $ | 2 500 FC | 50 | — |
| `mini` — Mini | 2 $ | 4 500 FC | 105 | +5 % |
| `essentiel` — Essentiel | 5 $ | 11 500 FC | 275 | +10 % |
| `pro` — Pro | 10 $ | 23 000 FC | 575 | +15 % |
| `business` — Business | 25 $ | 57 000 FC | 1 500 | +20 % |
| `entreprise` — Entreprise | 50 $ | 114 000 FC | 3 125 | +25 % |

La grille est une constante du code : `FINANCE_CREDIT_PACKS` dans `src/services/financeCredits.service.ts`.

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

- `GET /api/billing/finance-credits` : `metered`, `balance`, `expiresAt`, `currency`, `packs`, `welcomeCredits`, `validityMonths`, `canPurchase` (administrateur), `paymentEnabled`, `history` (20 derniers mouvements).
- `POST /api/billing/finance-credits/checkout` `{pack, currency: USD|CDF, method: mobile|card, phone?}` — administrateur uniquement ; refusé (400) aux entreprises hors RDC. Crée une ligne `subscription_payments` avec `product = 'finance_credits'`, `plan = <pack>`, `credits`, `months = NULL`, et renvoie la même forme que le paiement d'abonnement (`reference`, `method`, `amount`, `currency`, `url` pour la carte).
- Suivi : `GET /api/billing/flexpaie/payments/:reference` (le même que pour l'abonnement). Retours carte : `FRONTEND_URL/billing?tab=finance&flexpaie=approved|cancelled|declined&ref=…`.
- À la confirmation FlexPaie (callback ou suivi), une ligne `purchase` de référence `pay:<référence>` crédite les jetons et l'expiration passe à maintenant + 12 mois. L'abonnement (`paid_until`, plan) n'est pas modifié.

## Données

- `finance_credit_ledger` : journal en ajout seul (`welcome`, `purchase`, `consume`, `refund`, `expire`, `adjust`), `reference` unique.
- `companies.finance_credits` est toujours égal à la somme du journal de l'entreprise : les deux sont écrits dans la même instruction ou la même transaction. `companies.finance_credits_expire_at` porte l'expiration.
- Vérification : `SELECT c.id, c.finance_credits, COALESCE(SUM(l.delta), 0) FROM companies c LEFT JOIN finance_credit_ledger l ON l.company_id = c.id GROUP BY c.id HAVING c.finance_credits <> COALESCE(SUM(l.delta), 0);` doit être vide.

## Variable d'environnement

| Variable | Où | Rôle |
|---|---|---|
| `FINANCE_METER_SECRET` | ERP (Vercel + Render) **et** REM Finance (`foa-api`) | Secret partagé, au moins 32 caractères (par exemple `openssl rand -hex 32`). Différent de `JWT_SECRET` et de `ERP_SSO_SECRET`. |
| `FRONTEND_URL` | ERP | Déjà en place ; base des liens `billingUrl` / `exhaustedUrl`. |

## Ordre de mise en production

1. Appliquer `migrations/002_finance_credits.sql` sur la base Neon de production (additive et rejouable : le code en ligne continue de fonctionner).
2. Déployer le backend ERP.
3. Définir `FINANCE_METER_SECRET` sur l'ERP (Vercel et Render) et sur `foa-api` (REM Finance).
4. Déployer REM Finance.
5. Déployer le frontend ERP.
