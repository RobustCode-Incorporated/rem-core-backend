# Connexion Google / Microsoft et abonnements FlexPaie

## Ordre de mise en production

1. Appliquer `migrations/001_oauth_flexpaie.sql` sur la base Neon de production. La migration ne fait qu'ajouter : le code déjà en ligne continue de fonctionner.
2. Ajouter les variables ci-dessous sur Render (service `rem-core-backend`).
3. Déployer le backend, puis le frontend (Vercel `rem-core-frontend`).

## Variables d'environnement (Render)

| Variable | Obligatoire | Rôle |
|---|---|---|
| `API_PUBLIC_URL` | oui | URL publique de l'API, sans `/api` : `https://rem-core-backend.onrender.com` |
| `FRONTEND_URL` | oui | `https://erp.robust-code.com` |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | pour Google | Client OAuth « Application Web » |
| `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET` | pour Microsoft | Inscription d'application Entra ID |
| `MICROSOFT_TENANT` | non | `common` par défaut (comptes pro et personnels) |
| `FLEXPAIE_API_URL` | pour FlexPaie | URL de l'API transmise par FlexPaie à l'activation, sans `/` final |
| `FLEXPAIE_MERCHANT` | pour FlexPaie | Code marchand |
| `FLEXPAIE_TOKEN` | pour FlexPaie | Token marchand, **sans** le mot `Bearer` |
| `FLEXPAIE_PRICES_USD` | pour FlexPaie | Prix mensuels, grille RDC retenue le 15/12/2026 : `entree:19,standard:49,pro:99` |
| `FLEXPAIE_PRICES_CDF` | oui | `entree:45000,standard:110000,pro:225000` (≈ 2 270 FC le dollar, à revoir chaque trimestre) |
| `FLEXPAIE_CALLBACK_TOKEN` | recommandé | Token statique que FlexPaie enverra dans ses callbacks (`Authorization: Bearer …`) |
| `CRON_SECRET` | pour les rappels | Au moins 16 caractères ; en-tête `X-Cron-Secret` |
| `RESEND_API_KEY`, `BILLING_FROM_EMAIL` | pour les rappels | Envoi des e-mails J-7 / J-3 / J-0 |

Tant qu'un fournisseur n'est pas configuré, son bouton renvoie vers la connexion avec un message clair et l'option FlexPaie affiche « bientôt disponible ». Rien ne casse.

## Google Cloud Console

APIs & Services → Identifiants → Créer un ID client OAuth → Application Web.
- URI de redirection autorisée : `https://rem-core-backend.onrender.com/api/auth/oauth/google/callback`
- Écran de consentement : champs d'application `openid`, `email` et `profile`, puis publication en production.

## Microsoft Entra ID (portal.azure.com)

Inscriptions d'applications → Nouvelle inscription.
- Types de comptes : « Comptes dans un annuaire d'organisation et comptes Microsoft personnels ».
- URI de redirection (Web) : `https://rem-core-backend.onrender.com/api/auth/oauth/microsoft/callback`
- Certificats et secrets → nouveau secret client (noter sa date d'expiration).
- Configuration du jeton → ajouter la revendication facultative **`xms_edov`** (jeton ID). Sans elle, un compte Microsoft ne peut pas être relié automatiquement à un compte REM existant ayant la même adresse : la personne doit se connecter avec son mot de passe. La création d'un nouveau compte reste possible.

## FlexPaie

- URL de callback à communiquer : `https://rem-core-backend.onrender.com/api/webhooks/flexpaie`
- Mécanisme de sécurité à convenir avec FlexPaie : token statique (`FLEXPAIE_CALLBACK_TOKEN`), éventuellement combiné au filtrage IP.
- URL de l'API : `https://backend.flexpay.cd` (celle de l'intégration Hag & Ink). Depuis la Belgique, le port 443 ne répond pas : filtrage IP ou par pays probable, à faire confirmer par FlexPaie.
- Le callback ne sert que de signal : un paiement n'est appliqué qu'après l'appel `check/{orderNumber}` de REM, avec un montant et une devise identiques à la demande.

## Fonctionnement des abonnements FlexPaie

FlexPaie ne propose pas de prélèvement récurrent. Chaque paiement (1, 3, 6 ou 12 mois) prolonge `companies.paid_until`. Remises de prépaiement : 3 mois −5 %, 6 mois −10 %, 12 mois = 10 mois payés ; arrondi au dollar, ou par pas de 500 FC. Le Pro 12 mois (990 $) reste sous le plafond d'environ 1 000 $ par transaction mobile money. L'essai gratuit de 30 jours (Pro) ne demande aucun paiement ; à son terme, l'accès est suspendu jusqu'au premier paiement. L'état est recalculé à chaque connexion et à chaque lecture de la fiche entreprise.

Rappels : appeler `POST /api/billing/flexpaie/reminders` (en-tête `X-Cron-Secret`) une fois par jour. Sur Vercel, le cron de `vercel.json` appelle `GET` sur la même route avec `Authorization: Bearer <CRON_SECRET>` (voir `VERCEL-MIGRATION.md`).
