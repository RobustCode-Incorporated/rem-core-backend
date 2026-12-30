# Conservation, journal, clôtures et archives

Migrations `006_fiscal_records.sql` puis `006b_fiscal_records_lock.sql`. Code : `closing.service.ts`, `fiscalRecords.service.ts`, `company-deletion.controller.ts`.

Règles visées (dossier d'homologation, chapitres 7 et 8, arrêté 016/2025, art. 28) : tout est enregistré et conservé, une correction crée un nouvel enregistrement, l'état d'origine peut être restitué, clôtures journalière, mensuelle et annuelle, archives datées, figées et intègres.

**REM n'est pas homologué.** Rien ici ne vient du protocole de la DGI : groupes de taxation, e-MCF et QR restent à faire.

## Ordre de déploiement

1. Appliquer `006` en une seule fois (`psql -v ON_ERROR_STOP=1 -f`). Elle prend un verrou bref et abandonne au bout de 5 secondes plutôt que de bloquer les caisses : dans ce cas, la relancer. L'ancien backend continue de fonctionner, suppression d'entreprise comprise.
2. Déployer le backend. Il a besoin de `006` : sans elle, toutes les routes métier répondent 500.
3. Vérifier que **plus aucun** hôte ne sert l'ancien backend (Vercel et Render). Puis appliquer `006b`, qui interdit les suppressions.
4. Déployer le frontend.

`CRON_SECRET` existe déjà ; `vercel.json` ajoute une tâche par jour à 00 h 30 UTC.

Entre 1 et 3, une entreprise supprimée par l'ancien code perd encore ses factures : garder cet intervalle court. Si `006b` est appliquée trop tôt, l'ancien code répond « La suppression a échoué » et rien n'est perdu.

Retour arrière du code : retirer les déclencheurs `rem_keep` et `rem_keep_all` de `006b` ; `006` peut rester. Attention, l'ancien code ne connaît pas les entreprises fermées : leurs anciens jetons (90 jours) rouvriraient la lecture de l'identité légale, pas les données métier, l'accès restant fermé par `is_premium = false`.

## Fermeture d'une entreprise

| Conservé | Supprimé |
|---|---|
| Ventes enregistrées, factures et avoirs avec leurs lignes, y compris les données client imprimées | Comptes, mots de passe, liens Google et Microsoft |
| Compteurs, clôtures, journal (avec le nom de l'auteur) | Revendeurs, positions GPS, stocks |
| Identité légale et logos | Fiches clients |
| Articles présents sur une vente conservée | Autres articles, devis, commandes internes, brouillons |
| Paiements d'abonnement | Numéro de téléphone du payeur |

La ligne `companies` reste, avec `closed_at`, sans accès ni réouverture. L'adresse e-mail est libre : une nouvelle inscription crée une autre entreprise, qui ne voit rien de l'ancienne. L'abonnement Stripe est résilié juste avant la validation, comme avant.

Pour remettre l'archive d'une entreprise fermée : `npm run fiscal:archive -- <entreprise> <du> <au> [dossier]`.

## Journal

Écrit par des déclencheurs de la base, dans la transaction de l'action : aucun chemin ne peut l'oublier. `requireAuth` retient l'utilisateur de la requête et `withTransaction` le transmet à la base. Une écriture hors transaction (`db.query`) est inscrite sans auteur : c'est le cas de la création d'un article tant que `feat/drc-ready` n'est pas fusionnée.

Événements : `INVOICE_ISSUED`, `INVOICE_PAID`, `CREDIT_NOTE_ISSUED`, `SALE_CANCELLED`, `SALE_REOPENED`, `SALE_CHANGED` (ventes sans facture), `SETTINGS_CHANGED`, `PRODUCT_CREATED`, `PRODUCT_CHANGED`, `CLOSING_CREATED`, `ARCHIVE_EXPORTED`, `COMPANY_CLOSED`. `INVOICE_BASELINE` et `CREDIT_NOTE_BASELINE` reprennent une fois les pièces émises avant `006`.

Chaque ligne contient l'empreinte SHA-256 de la précédente. L'émission d'une facture ou d'un avoir y inscrit l'empreinte de tout son contenu : `rem_verify_fiscal_records(entreprise)` détecte donc aussi une facture modifiée.

**Limite.** Le propriétaire de la base peut couper les déclencheurs et recalculer toute la chaîne. Seule une empreinte gardée hors de REM le révèle : d'où les archives, à conserver ailleurs.

Colonnes modifiables d'une facture émise : `status` (vers `PAID` seulement), `updated_at`, `client_id` et `reseller_id` (vers vide), `fiscal_device_data`, `invoice_type_code` et `tax_group` (une fois). Toute colonne ajoutée plus tard à `documents` est figée par défaut : l'ajouter à la liste de `rem_freeze_documents` si elle doit bouger.

## Clôtures

- **Fuseau.** Celui de l'entreprise (`TIME_ZONES`), le même que la date des factures. Il est inscrit sur la clôture.
- **Contenu.** Une clôture couvre les numéros qui suivent la précédente du même type, jusqu'au dernier de la période. Chaque pièce est donc dans une seule clôture de jour, de mois et d'année. Par devise : premier et dernier numéro, nombre, HT, TVA, TTC, détail par taux, avoirs, encaissements, cumuls depuis la première facture.
- **Jour sans vente.** Clôturé à zéro, cumuls reportés : une journée absente se voit.
- **Paiement tardif.** La facture reste dans le jour de son émission. Le paiement est compté dans les encaissements du jour où il arrive. Pour une facture reprise dans le journal après coup, déjà payée, le jour du paiement est inconnu : il est compté au jour de la facture.
- **Avoir.** Compté le jour où il est émis. Un résultat négatif est possible.
- **Jours manqués.** Rattrapés du plus ancien au plus récent, une transaction courte par clôture. Une vente attend au plus une clôture, elle n'est jamais refusée.
- **Jour en cours.** Jamais clôturé avant minuit : une vente ultérieure serait refusée ou fausserait la clôture. L'écran montre des chiffres provisoires. Seule exception, la fermeture de l'entreprise (`final`).
- **À la demande.** Un administrateur clôture ce qui est terminé sans attendre la nuit.
- **Début.** Au jour de la première facture. Une entreprise sans facture n'a pas de clôture.
- **Ventes sans numéro de facture.** Hors clôture : elles n'ont pas de place dans la suite des numéros.

## Archive

Un ZIP daté : factures, avoirs, clôtures, journal et logos (JSON, une ligne par pièce), `MANIFEST.json`, `SHA256SUMS`, `LISEZMOI.txt`. Tout se vérifie sans REM. L'empreinte du ZIP est inscrite au journal. Limite de 4 Mo par archive sur Vercel : au-delà, choisir une période plus courte.

## À faire valider par un avocat ou un comptable congolais

1. Durée légale de conservation, point de départ, et sort des données ensuite. REM n'affiche aucune durée et ne supprime rien de lui-même.
2. Base légale pour garder, après la fermeture, les données client imprimées et le nom des auteurs dans le journal ; réponse à une demande d'effacement.
3. Qui conserve : le commerçant, Robust Code, ou les deux. Clause à prévoir dans les conditions d'utilisation, et modalités de remise après la fermeture.
4. Lieu de conservation : la base est hébergée en Europe.
5. Ventes enregistrées sans facture : conservation et traitement dans les clôtures.
6. Contenu et forme attendus des clôtures (jours sans vente, encaissements, plusieurs devises), exercice comptable différent de l'année civile, valeur d'une clôture automatique.
