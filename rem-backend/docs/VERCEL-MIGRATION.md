# Hébergement du backend sur Vercel

Le même code tourne sur Render (`npm start` → `node dist/app.js`, qui écoute un port) et sur Vercel (l'app Express exportée par défaut depuis `src/app.ts` devient une fonction unique, en Fluid compute). Rien ne change sur Render tant que la variable `VERCEL` n'existe pas.

## Points bloquants trouvés et corrections

| Point | Constat | Correction |
|---|---|---|
| `app.listen` | Appelé à l'import de `src/app.ts`. | Écoute seulement si le fichier est lancé directement et hors Vercel ; `export default app`. |
| Travail après la réponse | `flexpaieWebhook` répond 200 puis vérifie le paiement en arrière-plan ; Vercel peut geler la fonction dès la réponse envoyée. | La vérification passe par `waitUntil` (`@vercel/functions`). Hors Vercel, `waitUntil` ne fait rien et la promesse continue comme avant. |
| Tâche planifiée | Rappels de renouvellement : `POST /api/billing/flexpaie/reminders` avec `X-Cron-Secret`. Vercel Cron envoie un GET avec `Authorization: Bearer <CRON_SECRET>`. | Nouvelle route `GET` (Bearer, comparaison à temps constant) ; le `POST` reste inchangé. Cron quotidien à 07:00 UTC dans `vercel.json`. |
| Journaux | `pino` avec transport `pino-pretty` : un thread de travail et un module chargé par son nom à l'exécution, absent du paquet de la fonction ; `pino` et `pino-pretty` étaient en devDependencies. | `src/config/logger.ts` : JSON simple sur Vercel, `pino-pretty` ailleurs. `pino` passe en dependencies. |
| Dépendance `stripe` | Absente de `rem-backend/package.json` : résolue depuis le `node_modules` suivi par git à la racine du dépôt. | Ajoutée à `rem-backend/package.json` (même version 22.2.1 dans le lockfile). |
| Pool PostgreSQL | Pool `pg` par défaut (10 connexions, sans délai de connexion), un par instance. | Sur Vercel : `max` 3, connexions inactives fermées après 5 s, délai de connexion 10 s, `attachDatabasePool`. Réglable par `PG_POOL_MAX`, `PG_IDLE_TIMEOUT_MS`, `PG_CONNECT_TIMEOUT_MS`. Render garde les valeurs par défaut de `pg`. |
| Corps brut Stripe | `express.raw` est placé avant `express.json` : vérifié par un test sur l'app complète, avec une vraie signature. | Aucun changement. À confirmer sur la préversion (voir plus bas). |
| Rien à corriger | Aucun minuteur, cron interne, WebSocket, envoi de fichier ni écriture disque à l'exécution (les scripts de seed ne sont pas servis). L'état OAuth est un JWT et un cookie, l'idempotence est en base. Corps JSON limité à 100 Ko (sous la limite de 4,5 Mo). Appels externes bornés (OSRM 10 s). | — |

Durée maximale : 60 s (`vercel.json`). Les rappels envoient les e-mails un par un : cela tient largement tant qu'il y a quelques dizaines d'entreprises à relancer le même jour.

## Variables d'environnement à recopier (noms seulement)

À recopier depuis Render en Production (et en Preview si on teste avec une base de branche Neon) :

- `DATABASE_URL` : utiliser la chaîne Neon **avec pool**, c'est-à-dire l'hôte `…-pooler…` (PgBouncer, mode transaction). Les transactions `BEGIN … COMMIT` sur un même client restent valides.
- `JWT_SECRET`
- `ERP_SSO_SECRET` : **même valeur que REM Finance**, sinon le passage ERP → Finance casse.
- `FINANCE_URL`
- `API_PUBLIC_URL` : `https://erp-api.robust-code.com` une fois le domaine actif (défaut du code : l'URL Render).
- `FRONTEND_URL`
- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`
- `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET`, `MICROSOFT_TENANT`
- `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` (nouveau secret si on crée un nouveau point de terminaison Stripe), `STRIPE_PRICE_ENTREE`, `STRIPE_PRICE_STANDARD`, `STRIPE_PRICE_PRO`
- `FLEXPAIE_API_URL`, `FLEXPAIE_MERCHANT`, `FLEXPAIE_TOKEN`, `FLEXPAIE_PRICES_USD`, `FLEXPAIE_PRICES_CDF`, `FLEXPAIE_CALLBACK_TOKEN`
- `CRON_SECRET` (16 caractères ou plus ; Vercel l'envoie lui-même au cron)
- `RESEND_API_KEY`, `BILLING_FROM_EMAIL`
- `OSRM_URL` (facultatif)
- Facultatifs : `PG_POOL_MAX`, `PG_IDLE_TIMEOUT_MS`, `PG_CONNECT_TIMEOUT_MS`

Ne pas définir `PORT` (inutile sur Vercel). `VERCEL` est fourni par la plateforme.

## Réglages du projet Vercel

- Équipe : `robust-codes-projects`. Dépôt GitHub `RobustCode-Incorporated/rem-core-backend`.
- Root Directory : `rem-backend`.
- Framework Preset : Express (détecté par `src/app.ts`, qui importe `express` et exporte l'app).
- Install : `npm install` (défaut). Build : défaut (`npm run build` lance `tsc`, qui ne sert qu'à vérifier les types ; Vercel compile lui-même `src/app.ts`).
- Région des fonctions : `fra1` (Francfort, à côté de Neon `aws-eu-central-1`), fixée dans `vercel.json`.
- `vercel.json` : `maxDuration` 60 s sur `src/app.ts`, cron `GET /api/billing/flexpaie/reminders` à `0 7 * * *` (UTC). Les crons ne tournent que sur le déploiement de production.

## Domaine

Domaine stable de l'API : **`erp-api.robust-code.com`**. Les URI de redirection OAuth, le webhook Stripe, le callback FlexPaie et `VITE_API_URL` pointent vers ce nom : on pourra changer d'hébergeur plus tard sans retoucher Google, Microsoft, Stripe ni FlexPaie.

DNS chez GoDaddy : `CNAME erp-api → cname.vercel-dns.com` (ou un enregistrement A vers `76.76.21.21`), puis ajouter le domaine au projet Vercel. Pendant la transition, on peut d'abord faire pointer ce nom vers Render, puis basculer le CNAME vers Vercel.

## Bascule

1. Créer le projet Vercel (réglages ci-dessus), recopier les variables, déployer une **préversion**.
2. Tests de fumée sur l'URL de préversion :
   - `GET /health` → `{"status":"UP","database":"CONNECTED"}`
   - connexion par e-mail et mot de passe, lecture des produits et des ventes ;
   - `GET /api/billing/flexpaie/reminders` sans jeton → 401 ; avec `Authorization: Bearer <CRON_SECRET>` → 200 ;
   - Stripe : envoyer un événement de test depuis le tableau de bord vers la préversion (signature acceptée = corps brut intact) ;
   - lire les journaux Vercel : JSON lisible, pas d'erreur de transport `pino`.
3. Ajouter le domaine `erp-api.robust-code.com` au projet, régler le DNS, attendre le certificat.
4. Ajouter les **nouvelles** URI de redirection, en gardant celles de Render :
   - Google : `https://erp-api.robust-code.com/api/auth/oauth/google/callback`
   - Microsoft Entra ID : `https://erp-api.robust-code.com/api/auth/oauth/microsoft/callback`
5. Passer `API_PUBLIC_URL` à `https://erp-api.robust-code.com` sur Vercel, redéployer en production.
6. Stripe : créer un point de terminaison `https://erp-api.robust-code.com/api/webhooks/stripe` (mêmes événements), mettre son secret dans `STRIPE_WEBHOOK_SECRET`, désactiver l'ancien après vérification.
7. FlexPaie : communiquer le callback `https://erp-api.robust-code.com/api/webhooks/flexpaie`. Les paiements déjà demandés gardent l'ancienne URL de callback : Render doit rester actif (la page de facturation vérifie aussi les paiements par interrogation).
8. Frontend (`rem-core-frontend`) : `VITE_API_URL` → `https://erp-api.robust-code.com`, redéployer.
9. Arrêter le planificateur des rappels côté Render (s'il existe) pour ne pas doubler les e-mails. Le marqueur `renewal_reminder_sent` empêche déjà un deuxième envoi le même jour.
10. Garder Render en marche **7 jours** comme retour arrière, puis le supprimer et retirer ses URI de redirection chez Google et Microsoft.

## Retour arrière

- DNS : remettre `erp-api.robust-code.com` vers Render (le service doit accepter ce domaine personnalisé), ou repasser `VITE_API_URL` du frontend à l'URL Render et redéployer.
- Remettre `API_PUBLIC_URL` sur Render à la valeur utilisée, réactiver l'ancien point de terminaison Stripe et l'ancien callback FlexPaie si on les avait coupés.
- Les URI de redirection Render sont restées actives : la connexion Google et Microsoft fonctionne tout de suite.
- La base Neon est commune aux deux : aucune donnée à migrer dans un sens ou dans l'autre.

## Points d'attention

- **FlexPaie et les adresses IP** : FlexPaie filtre peut-être les IP (depuis la Belgique, le port 443 de l'API ne répondait pas). Les IP de sortie de Vercel sont dynamiques : si FlexPaie exige une liste blanche, il faudra Static IPs de Vercel (option payante) ou un relais à IP fixe. À faire confirmer par FlexPaie **avant** la bascule.
- **Démarrage à froid** : la première requête après une période d'inactivité charge l'app (bcrypt, Stripe, pg) puis ouvre une connexion Neon ; quelques centaines de millisecondes à environ une seconde de plus. Neon peut aussi suspendre son calcul : réveil de l'ordre de la seconde.
- **Connexions Neon** : chaque instance a son propre pool. Utiliser la chaîne `-pooler` et garder `PG_POOL_MAX` bas.
- **Corps brut Stripe** : testé localement de bout en bout. Si, sur Vercel, la signature échouait alors que le secret est bon, ajouter la variable `NODEJS_HELPERS=0` (désactive l'analyse automatique du corps par Vercel) et redéployer.
- **Clé `functions` de `vercel.json`** : elle vise `src/app.ts`. Si la compilation Vercel signale que ce motif ne correspond à aucune fonction, régler la durée maximale dans les réglages du projet et retirer ce bloc.
- **Cron** : planifié à l'heure près. Il ne tourne que sur la production, jamais sur les préversions.
- **`node_modules` suivi par git** : une partie de `node_modules` est versionnée (racine et `rem-backend`). Cela n'empêche pas le déploiement, mais il faudra le sortir du dépôt.
