# Registre des entreprises — suggestions de noms à l'inscription

Quand une personne crée son espace REM (inscription par mot de passe ou après Google/Microsoft),
le champ **Nom de l'entreprise** propose, dès 2 caractères, des entreprises issues d'un registre
officiel du pays choisi. Choisir une suggestion remplit le nom et enregistre le numéro de registre
sur l'entreprise (`companies.registry_id`, `companies.registry_source`). La saisie libre reste
toujours possible.

| Pays | Source | État |
|---|---|---|
| Belgique (`BE`) | BCE/KBO Open Data — SPF Économie | **Complet** : toutes les personnes morales actives en situation normale |
| RDC (`CD`) | Pas de registre ouvert ; amorce depuis une liste officielle publique de la DGI | **Partiel** (51 entreprises) en attendant un flux officiel — voir §5 |

## 1. API

`GET /api/company-suggestions?country=BE|CD&q=<texte>` — public (utilisé avant que le compte existe).

- `q` : 2 à 80 caractères ; comparé sans accents, sans ponctuation, sans casse.
- 8 résultats maximum : d'abord les noms qui **commencent par** la saisie (les plus courts d'abord),
  puis ceux qui **ressemblent** (similarité de trigrammes `pg_trgm`, un mot au milieu du nom compte).
  Avec 2 caractères, seule la recherche « commence par » est faite.
- Réponse : `[{ name, registryId, legalForm, city, postalCode, country, source, sourceUpdatedAt }]`.
- `Cache-Control: public, max-age=60, s-maxage=300` : le navigateur garde la réponse 1 min, le CDN Vercel 5 min.
- Limite par IP : 120 requêtes/minute (variable `COMPANY_SUGGESTIONS_RATE_PER_MIN`), réponse `429` + `Retry-After`.
  La limite est **en mémoire** : sur Render (un seul processus) elle est globale ; sur Vercel chaque instance
  de fonction a sa propre mémoire, la limite vaut donc « par IP et par instance chaude ». C'est un frein contre
  l'aspiration scriptée, pas un quota strict. Pour un quota strict il faudrait un compteur partagé (Postgres,
  Upstash Redis) ou le pare-feu Vercel (règle de rate limiting sur `/api/company-suggestions`).
- Entreprises déjà créées dans REM : `COMPANY_SUGGESTIONS_FROM_REM=true` ajoute les **noms seuls**
  (aucun autre détail) des entreprises REM du même pays. **Désactivé par défaut** : cela révèle à un inconnu
  qu'une entreprise est cliente de REM — à n'activer qu'après décision explicite (et mention dans la politique
  de confidentialité).

Code : `src/routes/company-suggestions.routes.ts`, `src/services/company-registry/` (`suggest.ts`,
`normalize.ts`, `sources.ts`, `kbo.ts`, `cd-seed.ts`, `link.ts`). Front : `CompanyNameCombobox.vue`.

## 2. Base de données

Migration `migrations/003_company_registry.sql` (additive, rejouable ; numéro 003 car la PR #7 ajoute 002) :

- `CREATE EXTENSION IF NOT EXISTS pg_trgm` ;
- table `company_registry` (`country`, `source`, `registry_id`, `name`, `name_norm`, `alt_names`, `legal_form`,
  `city`, `postal_code`, `status`, `started_on`, `source_updated_at`, `imported_at`), unique sur
  `(country, source, registry_id)` ;
- index GIN trigrammes sur `name_norm` + index B-tree `(country, name_norm)` pour « commence par » (`name_norm` est en `COLLATE "C"` : le même index sert `LIKE 'abc%'` et le tri) ;
- `companies.registry_id`, `companies.registry_source` (facultatifs).

`name_norm` = nom principal puis autres dénominations (abréviation, nom commercial, autre langue), normalisés
par `normalizeName()` (minuscules, sans accents ni ponctuation). La normalisation est faite dans le code, à
l'import et à la recherche : pas besoin de l'extension `unaccent`.

L'enregistrement du n° de registre à l'inscription est fait **après** la création du compte et ne bloque jamais
l'inscription : si la migration n'a pas encore tourné, le compte est créé quand même.

**Ordre de mise en production** : appliquer la migration 003, importer le registre, puis déployer le backend et
le frontend (l'endpoint répond 500 tant que la table n'existe pas ; le front masque alors simplement les suggestions).

## 3. Belgique — BCE/KBO Open Data

### Source et licence

- Page officielle (SPF Économie) : https://economie.fgov.be/en/themes/enterprises/crossroads-bank-enterprises/services-everyone/public-data-available-reuse/cbe-open-data
- Portail de téléchargement (compte gratuit) : https://kbopub.economie.fgov.be/kbo-open-data
- Licence : https://economie.fgov.be/sites/default/files/Files/Entreprises/BCE/Licence-BCE-Open-Data-Conditions-d-utilisation.pdf
- Fichiers CSV : un fichier **complet** et un fichier de **mise à jour** (changements depuis le précédent),
  publiés **chaque jour** (licence art. 5.2), disponibles **31 jours**. Gratuit (art. 7). SFTP possible sur
  demande à kbo-bce-webservice@economie.fgov.be.

Ce que la licence impose et comment c'est respecté :

| Article | Exigence | Mise en œuvre |
|---|---|---|
| 2.2 | Pas de marketing direct avec des données personnelles ; toute donnée d'une entité **personne physique** est personnelle | Les personnes physiques (indépendants, `TypeOfEnterprise = 1`) ne sont **jamais** importées, quel que soit le périmètre. Les suggestions servent à remplir un formulaire, pas à prospecter. |
| 2.3 | Réutilisation limitée à la **finalité déclarée** à l'inscription au portail | **Action propriétaire** : le compte KBO Open Data existant a été ouvert pour Precall avec la finalité « base de prospection B2B… ». Ajouter (ou déclarer sur un compte dédié REM) : « Suggestions de dénominations d'entreprises lors de l'inscription à un logiciel de gestion (ERP REM) ». |
| 2.7 | Ne pas altérer les données | Noms recopiés tels quels ; seule une copie normalisée sert à la recherche. |
| 2.8 | Indiquer la source et la date de mise à jour | `source_updated_at` = date du fichier ; le front affiche « Source : BCE Open Data (SPF Économie), données du JJ/MM/AAAA » sous les suggestions. |
| 2.1 | RGPD : droits d'accès, de rectification, d'opposition | Seules des personnes morales sont stockées. Une demande de retrait : `DELETE FROM company_registry WHERE country='BE' AND registry_id='…'`. |
| 10.5 | La licence prend fin sans téléchargement pendant un an | Le rafraîchissement mensuel (§3.4) suffit. |
| 11 | Licence personnelle, non cessible | L'import est fait par Robust Code pour son propre service. |

### Périmètre et volumétrie

Fichier complet du 03/12/2026 (extrait n° 563, données du 02/12/2026) :

| | Nombre |
|---|---|
| Entités actives dans le fichier | 1 975 291 |
| Personnes physiques (exclues, licence) | 775 166 |
| Personnes morales en situation non normale (faillite, liquidation, … exclues) | 60 527 |
| **Personnes morales actives en situation normale (importées)** | **1 139 598** |

Mesure réelle sur la branche Neon de test (PostgreSQL 17) après import complet :

| Élément | Taille |
|---|---|
| Table (1 139 598 lignes, nom moyen 23 caractères ; 96 493 avec d'autres dénominations) | 181 Mo |
| Index trigrammes GIN (`name_norm`) | 69 Mo |
| Index « commence par » (`country, name_norm`) | 54 Mo |
| Contrainte unique (`country, source, registry_id`) | 44 Mo |
| Clé primaire | 24 Mo |
| **Total** | **372 Mo** (après `VACUUM FULL` ; ~400 Mo juste après un premier import) |

Coût indicatif sur le plan Neon Launch : ~0,4 Go de stockage en plus sur la branche qui porte les données
(la branche de production si l'import y est fait). Une branche de test qui ne sert plus peut être supprimée.

Le total reste nettement **sous 1 Go** : le périmètre complet (toute la Belgique) est retenu. Le périmètre reste
configurable si la facture de stockage Neon (plan Launch) doit baisser : `--region brussels|wallonia|flanders`
ou `--zip 1000-1299,…` (code postal du siège social).

Champs gardés par entreprise : n° d'entreprise, dénomination (français en priorité, sinon néerlandais, allemand,
anglais), jusqu'à 6 autres dénominations (autres langues, abréviation, nom commercial), forme juridique
(abréviation usuelle — SRL, SA, ASBL, SC… — sinon libellé officiel français), code postal et commune du
**siège social**, date de début. Ni adresse complète, ni contact, ni activité NACE.

### Import

Le zip n'est jamais décompressé sur disque (lecture en flux avec `unzip -p`). Mémoire : ~2 Go pour le pays entier
(`NODE_OPTIONS=--max-old-space-size=4096`). La base cible est **toujours explicite** (jamais le `DATABASE_URL`
du backend par défaut) et rien n'est écrit sans `--yes`.

```bash
cd rem-backend
export TARGET_DATABASE_URL='postgresql://…'   # chaîne Neon de la base visée (jamais commitée)

# 0) relecture sans base : chiffres du fichier
npx ts-node --transpile-only scripts/import-kbo.ts ~/Downloads/KboOpenData_0563_2026_12_03_Full.zip --dry-run

# 1) premier import (applique la migration 003, recrée les index après le chargement = plus rapide)
NODE_OPTIONS=--max-old-space-size=4096 npx ts-node --transpile-only scripts/import-kbo.ts \
  ~/Downloads/KboOpenData_<n>_<aaaa>_<mm>_<jj>_Full.zip \
  --target-env TARGET_DATABASE_URL --migrate --rebuild-indexes --yes

# 2) mises à jour (fichiers Update, dans l'ordre de leur numéro, tous ceux postérieurs au Full importé)
npx ts-node --transpile-only scripts/import-kbo.ts ~/Downloads/KboOpenData_<n>_…_Update.zip \
  --target-env TARGET_DATABASE_URL --yes

# Téléchargement automatique (compte KBO Open Data dans KBO_USER / KBO_PASSWORD, fichier temporaire supprimé ensuite)
KBO_USER=… KBO_PASSWORD=… npx ts-node --transpile-only scripts/import-kbo.ts --download full \
  --target-env TARGET_DATABASE_URL --rebuild-indexes --yes
```

- Fichier **complet** : upsert de toutes les lignes (idempotent), puis suppression des entreprises BE/KBO qui ne
  sont plus dans le fichier (radiées, passées en faillite…) — `--keep-missing` pour ne rien supprimer.
- Fichier de **mise à jour** : une entité modifiée figure dans `<fichier>_delete.csv` et ses lignes actuelles dans
  `<fichier>_insert.csv`. Le script fusionne avec ce qui est déjà en base (nom, siège, forme juridique), retire les
  entreprises radiées ou sorties du périmètre, et ignore les nouvelles entités dont il ne connaît pas la forme.
- `--download` : connexion au formulaire du portail (`j_username` / `j_password`) puis lecture de la page des
  fichiers. **Non vérifié de bout en bout** (aucun compte disponible pendant le développement) : si le portail
  change, télécharger le zip à la main et passer son chemin.

### Rafraîchissement

- **Mensuel** (recommandé) : un fichier complet le 1er du mois → `--rebuild-indexes --yes`. Ce rythme suffit pour
  des suggestions (une entreprise créée dans le mois peut toujours taper son nom librement).
- Optionnel, **quotidien** : fichiers Update via un cron (GitHub Actions ou Render cron job ; pas Vercel Cron, la
  durée max d'une fonction et l'absence de `unzip` ne conviennent pas). Les mises à jour représentent quelques
  centaines de lignes par jour.
- Chaque fichier reste 31 jours sur le portail : un import manqué se rattrape en rejouant le dernier fichier complet.

## 4. Performance

Requête mesurée avec `EXPLAIN ANALYZE` sur la branche de test (1,14 M lignes BE) :

| Saisie | Chemin | Temps d'exécution serveur |
|---|---|---|
| `societe generale` | « commence par » (≥ 8 résultats, trigrammes sautés) | 0,2 ms |
| `garage du centre` | 3 « commence par » + trigrammes | 30 ms (cache froid) |
| `boulangeire` (faute de frappe) | trigrammes seuls | 10 ms |
| `immo` (avant optimisation, tri de 8 353 + 29 429 candidats) | — | 407 ms → corrigé |

Deux choix gardent le coût borné quelle que soit la saisie :
- « commence par » lit au plus 64 noms **dans l'ordre de l'index** (colonne `name_norm` en `COLLATE "C"`),
  puis garde les 8 plus courts ;
- la recherche par trigrammes ne s'exécute **que si moins de 8 noms commencent par la saisie** (filtre
  ponctuel dans la même requête). Les mots fréquents (`holding`, `invest`, `bvba`, `solutions`, `sprl`…) ont
  tous ≥ 8 résultats « commence par » : ils ne déclenchent jamais de grand balayage.

Aller-retour mesuré depuis un Mac à Bruxelles (`scripts/bench-suggestions.ts`) : médiane 46 à 305 ms, dominée
par le réseau (un simple `SELECT 1` y prend 61 à 378 ms, médiane 157 ms). En production, Vercel `fra1` et Neon
`eu-central-1` sont tous deux à Francfort : le réseau ajoute quelques millisecondes, la cible < 150 ms est tenue
avec une large marge (les résultats sont en plus mis en cache 5 min par le CDN Vercel).

## 5. RDC — état des sources officielles (décembre 2026)

Constat : **il n'existe pas aujourd'hui de registre des entreprises congolais ouvert, téléchargeable et
réutilisable**, ni d'API publique.

| Organisme | Ce qui est public | Réutilisation |
|---|---|---|
| **GUCE / e-GUCE** (Guichet Unique de Création d'Entreprise, établissement public sous tutelle du ministère de la Justice) — https://eguce.net (ex guichetunique.cd) | Pages « Répertoire national » (https://eguce.net/repertoire), « Retrouver une entreprise » (https://eguce.net/retrouver-entreprise, par n° RCCM ou nom, redirige vers https://rccm.cd), « Journal d'annonces légales » (https://eguce.net/journal-annonces). Le répertoire affiche quelques fiches d'exemple (nom, RCCM, statut, ville, forme, secteur), sans export ni API. | Conditions d'utilisation (https://eguce.net/conditions) : **interdit** d'« extraire massivement, indexer ou revendre les données du répertoire national ou du journal d'annonces légales » ; « toute reproduction ou réutilisation à des fins commerciales est soumise à l'autorisation écrite du GUCE ». → **Ne pas aspirer** ; demander une autorisation. |
| **RCCM** (registre OHADA tenu par les greffes des tribunaux de commerce, centralisé via le GUCE) — https://rccm.cd | Recherche unitaire derrière une protection anti-robot. | Aucune licence de réutilisation publiée. |
| **DGI** (Direction Générale des Impôts) — https://www.dgi.gouv.cd | Les entrées de menu « Liste des assujettis » et « Liste des introuvables » ne mènent nulle part (liens vides) ; pas de recherche par NIF. Publie des listes ponctuelles, dont la **liste des SFE homologués et DEF agréés** (facture normalisée) : https://dgi.gouv.cd/wp-content/uploads/2026/11/LISTE-DES-SFE-HOMOLOGUES-ET-DEFS-AGREE-AU-22-OCTOBRE-2026.pdf | Aucune condition de réutilisation publiée ; document officiel publié pour l'information du public. |
| **Ministère de l'Économie Nationale** | Pas de répertoire public des opérateurs économiques. Une plateforme de géolocalisation (avis de non-objection, ~2 600 opérateurs à Kinshasa) et l'application E-Kazi (interconnexion GUCE ↔ ministère) sont annoncées ; le Conseil des ministres du 25/09/2026 a demandé un **identifiant unique des entreprises**. | Non publié. |
| **ARSP** (sous-traitance, https://arsp.cd) | Listes ponctuelles (sous-traitants recommandés, sociétés radiées). | Pas de licence ; listes partielles et datées. |
| **ANAPI**, **FEC** | Annuaires d'investisseurs / de membres, non exhaustifs. | Pas de licence ouverte connue. |
| **OpenCorporates** | La RDC figure dans la liste des registres avec un score d'ouverture de **0** (pas de données importables). | — |

### Ce qui est implémenté pour la RDC

1. **Interface de source** (`src/services/company-registry/sources.ts`, `RegistrySource` + `upsertRegistryRows`) :
   un flux officiel (export GUCE/RCCM, API future de l'identifiant unique) s'ajoute par un script d'import, sans
   toucher à l'endpoint ni au front.
2. **Amorce officielle** : `data/registry/cd-dgi-sfe-2026-10-22.csv` — 51 personnes morales citées dans la liste
   DGI du 22/10/2026 (raison sociale, NIF comme `registry_id`, forme, ville). Recopiées à la main depuis le PDF ;
   établissements de personnes physiques (« Ets ») et contacts exclus. Source `DGI-SFE`, date `2026-10-22` sur
   chaque ligne, mention affichée sous les suggestions. Import : `npx ts-node --transpile-only scripts/seed-cd.ts --target-env TARGET_DATABASE_URL --yes`.
   Limite assumée : 51 entreprises (éditeurs de logiciels de facturation et grandes entreprises), utile surtout
   pour démontrer le parcours.
3. **Entreprises déjà créées dans REM** : drapeau `COMPANY_SUGGESTIONS_FROM_REM` (désactivé par défaut, noms seuls).

### Ce que le propriétaire doit faire pour obtenir un flux officiel RDC

1. **GUCE** — 482, avenue de la Science, Kinshasa-Gombe · contact@eguce.net · +243 984 737 663.
   Demander par écrit (art. 6 des conditions d'utilisation) :
   - l'**autorisation de réutiliser** les données du Répertoire national des entreprises à des fins de
     pré-remplissage (dénomination, n° RCCM, ID national, forme juridique, ville, statut actif/radié) dans un
     logiciel de gestion destiné aux PME congolaises ;
   - un **export** (CSV) ou un **accès API** au répertoire, avec une fréquence de mise à jour (hebdomadaire ou
     mensuelle) et les conditions (gratuit / redevance, mention de source) ;
   - à défaut, la liste des entreprises **actives** par province (Kinshasa, Haut-Katanga, Lualaba en priorité).
   Argument : REM pousse les PME vers la formalisation (n° RCCM saisi à l'inscription), ce qui sert l'objectif
   du GUCE et du futur identifiant unique.
2. **Ministère de l'Économie Nationale** (cabinet / direction en charge du climat des affaires) : demander à être
   associé au projet d'**identifiant unique des entreprises** et à son API de vérification dès sa mise en service.
3. **DGI** : demander si la « Liste des assujettis » (menu du site, vide aujourd'hui) sera publiée, et sous quelles
   conditions de réutilisation ; à défaut, confirmation écrite que l'usage de la liste SFE/DEF publiée est accepté.
4. Une fois un fichier obtenu : écrire `scripts/import-<source>.ts` sur le modèle de `seed-cd.ts`
   (`source` ≤ 20 caractères, p. ex. `GUCE-RCCM`, `registry_id` = n° RCCM), documenter la licence ici.

## 6. Vérifications avant production (checklist)

- [ ] Finalité « suggestions à l'inscription ERP » ajoutée au compte KBO Open Data (licence art. 2.3).
- [ ] Migration 003 appliquée sur la base cible (après la 002 de la PR #7, l'ordre n'a pas d'importance : aucune dépendance).
- [ ] Import BE complet + seed RDC sur la base cible ; `SELECT count(*) FROM company_registry GROUP BY country`.
- [ ] Déploiement backend puis frontend ; essai : Belgique → « boulang », RDC → « marsav ».
- [ ] Rafraîchissement mensuel planifié (§3).
