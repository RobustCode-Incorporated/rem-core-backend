# Données de registre versionnées

Seules des listes **publiques, officielles et sans données personnelles** (personnes morales :
dénomination, identifiant fiscal, ville) sont versionnées ici. Le registre belge (BCE/KBO) n'est
jamais versionné : il est importé directement depuis le fichier officiel (`scripts/import-kbo.ts`).

| Fichier | Source | Date des données |
|---|---|---|
| `cd-dgi-sfe-2026-10-22.csv` | DGI (RDC), « Liste des SFE homologués et DEF agréés au 22 octobre 2026 » — https://dgi.gouv.cd/wp-content/uploads/2026/11/LISTE-DES-SFE-HOMOLOGUES-ET-DEFS-AGREE-AU-22-OCTOBRE-2026.pdf | 22/10/2026 |

Pour `cd-dgi-sfe-2026-10-22.csv` : fournisseurs et entreprises cités dans la liste, recopiés à la main
depuis le PDF (colonnes Fournisseur / Raison sociale, NIF, ville de l'adresse). Les établissements
(« Ets », personne physique) ont été exclus, ainsi que les contacts (e-mails, téléphones) et une
entrée dont le NIF était illisible (BRASIMBA). Voir docs/COMPANY-REGISTRY.md.
