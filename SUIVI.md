# Suivi du projet — Lia fait les courses (ex « Courses — Famille Bueno »)

Document de référence maintenu à jour pour conserver le contexte technique, l’état déployé, les règles du projet et l’historique des évolutions entre conversations.

> **Dépôt public** : aucune donnée personnelle de courses, aucun secret `.env*` ni aucun jeton `cb_...` ne doit être stocké ici.

---

## 1. Vue d’ensemble & URLs actives

| Élément | URL / Valeur |
| --- | --- |
| Nom affiché de l’application | **Lia fait les courses** |
| Application web (domaine principal) | https://courses-buenos.cloud.run |
| URL Cloud Run de secours | https://courses-buenos-kgeen4rx5q-ew.a.run.app |
| Page invité (accès par code) | https://courses-buenos.cloud.run/invite |
| Passerelle Agents IA — API REST | `https://courses-buenos.cloud.run/api/agent` |
| Passerelle Agents IA — OpenAPI 3.1 (public) | https://courses-buenos.cloud.run/api/agent/openapi.json |
| Passerelle Agents IA — MCP distant (Streamable HTTP) | `POST https://courses-buenos.cloud.run/mcp` |
| Santé serveur | `GET https://courses-buenos.cloud.run/api/health` |
| Dépôt GitHub | `Ludovic-prog/courses-buenos` (public) |

---

## 2. Infrastructure Google Cloud & Firebase

| Ressource | Valeur |
| --- | --- |
| Projet GCP / Firebase | `reflected-processor-r3zd3` (**Blaze**, facturation activée le 2026-12-29) |
| Région canonique | `europe-west1` |
| Service Cloud Run | `courses-buenos` (`nodejs22`, `--no-build --run-upload --max=1 --no-cpu-boost`) |
| Révision Cloud Run active | `courses-buenos-00016-cnf` (déployée automatiquement au merge de la PR `#116`, 100 % du trafic) |
| Base Firestore Enterprise | `courses-buenos-db` (`--free-tier-limited`, `europe-west1`) |
| Aperçu PR (CI/CD `#89`) | Service Cloud Run `courses-buenos-preview` + base Firestore `courses-buenos-test` (`europe-west1`), déployés par GitHub Actions à chaque PR |
| Règles Firestore | `firestore.rules` (audit `4/5`, ruleset actif `7dbeeed3-0e70-4fe2-896c-fb7c2c7eb964`) + `firebase-blueprint.json` |
| Authentification | Firebase Auth (Google Sign-In), domaines autorisés incluant `courses-buenos.cloud.run`, les URLs `.run.app` et `localhost` |
| Firebase Web App | Config dans `firebase-applet-config.json` (`firestoreDatabaseId: "courses-buenos-db"`) |

---

## 3. Architecture du dépôt

### Backend (Node.js 22 / Express / Firebase Admin)
- `server.js` : serveur Express servant `public/`, démarrage (`ensureSeeded`, `ensureSchemaMigrated`), et routes :
  - `/api/health`, `/api/me`
  - `/api/version` — révision Cloud Run en service (`K_REVISION`), relue périodiquement par les pages pour afficher la bannière de mise à jour (#112)
  - `/api/admin/members` (`POST`, `DELETE`) — gestion admin des comptes autorisés en accès complet
  - `/api/events/:eventId/members` (`POST`, `DELETE`) — invités Google autorisés sur un événement
  - `/api/invited-events/*` — API dédiée aux invités Google en mode événement restreint (inclut `POST /api/invited-events/:eventId/items/move-batch` pour déplacement partiel en lot)
  - `/api/events/:eventId/share` (`POST`, `DELETE`) et `/api/guest/*` — partage par code (`/invite`, inclut `POST /api/guest/items/move-batch`)
  - Monte `agent-api.js` sur `/api/account/agent-tokens`, `/api/agent` et `/mcp`
- `agent-api.js` : passerelle sécurisée pour les agents IA :
  - `/api/account/agent-tokens` (`GET`, `POST`, `DELETE`) — chaque compte connecté gère uniquement ses propres jetons (`ownerEmail === req.callerEmail`), plafonds : **10 jetons actifs/compte**, **60 global**, stockage haché SHA-256 côté serveur dans `/agentTokens`
  - `/api/agent/*` — API REST JSON (courses, bulk upsert avec déduplication sans accents, récap, recettes & ingrédients, événements & repas, **semainier `/planning` : repas & placements, cf. #118/#119**)
  - `/api/agent/openapi.json` — schéma OpenAPI 3.1 public
  - `POST /mcp` — serveur MCP distant stateless JSON-RPC 2.0

### Frontend (ES Modules bundlés avec esbuild)
- `src/app.js` & `src/firebase-client.js` → compilés vers `public/dist/app.bundle.js` (ignoré par git, inclus dans l’upload Cloud Run)
- `public/index.html`, `public/styles.css`, `public/manifest.webmanifest`, `public/sw.js`
- `public/invite.html`, `public/invite.js`, `public/invite.css` — page invité autonome (code de partage)
- Modales clés :
  - **👤 Moi / Mon compte** (`#accountOverlay`, accessible depuis le 5e onglet `Moi` en bas à droite et depuis le bandeau invité) : profil, déconnexion, accès **⚙️ Administration** (famille/admin uniquement), **Mes jetons Agents IA** (génération & révocation personnelles), **Prompt prêt à fournir à une IA** (onglets **Meta Muse / API REST** et **Gemini / MCP** + **Copier config MCP JSON**)
  - **⚙️ Administration** (`#adminOverlay`, ouverte depuis **Moi**) : rayons/catégories partagés et **Personnes autorisées (accès complet)** (admin uniquement)
  - **👥 Personnes autorisées** (`#eventAccessOverlay`) : accessible depuis le menu d’un événement (`☰`)
  - **＋ Ajout rapide** (`#addCourseOverlay`, `#addRecetteOverlay`, `#addEventItemOverlay`) : bottom-sheets ouvertes par le FAB `＋`, **`＋ Créer « … »`** depuis la recherche, ou le `＋` au bout de chaque partie/catégorie d’événement
  - **⇄ Déplacer vers…** (`#findOverlay`) : popup flex à en-tête/recherche fixes, déplacement partiel (quantité > 1), récap et boutons Annuler/Enregistrer fixes en bas
  - **🍳 Import recette → événement** (`#importRecetteOverlay`, accessible depuis `#partOverlay`) : import d’une recette (titre/préparation avec gestion de conflit + ingrédients pour N personnes) réservé aux comptes famille/admin (masqué pour `event_guest`)
  - **🍳 Mode cuisine** (`#cookOverlay`, bouton « 🍳 Cuisiner » sur la fiche recette) : plein écran, ingrédients cochables avec quantités recalculées selon le nombre de personnes, étapes tappables avec étape courante mise en avant, écran maintenu allumé via le Wake Lock existant, état persisté en `localStorage` (`cook:<recetteId>`)
- Quantités d’articles **structurées** (#108/#109) : champs optionnels `qteNombre` (nombre ou null) + `qteUnite` (liste contrôlée `COURSE_UNITS`, alignée sur les unités d’ingrédients + paquet/sachet/tranche) sur `/courses` ; le libellé `quantite` est composé automatiquement à chaque écriture (app et API agents), l’affichage et le récap préfèrent les champs structurés et retombent sur l’analyse du libellé libre pour les articles non migrés. Règles Firestore : champs autorisés en option (audit indépendant requis avant déploiement, cf. §2 d’`AGENTS.md`).
- Déroulement des recettes (#111) : `etapes` peut contenir une mise en forme HTML **assainie à l’affichage** (liste blanche h3/h4/strong/em/listes, aucun attribut) ; sans balises, le texte est découpé en **étapes numérotées** (paragraphes, ou lignes si le texte n’a qu’un bloc ; une suite de « - … » devient une liste). Aperçu en direct dans le formulaire d’édition.

### CI & Déploiement
- `.github/workflows/ci.yml` : exécuté automatiquement sur chaque Pull Request et push sur `main` :
  - Syntaxe Node 22 (`server.js`, `agent-api.js`, `public/invite.js`, `public/sw.js`) et Bash (`deploy.sh`)
  - Validation JSON (`package.json`, `firebase-applet-config.json`, `firebase-blueprint.json`, `public/manifest.webmanifest`)
  - Contrôles d’hygiène du dépôt public (absence de `seed-data.json`, `.env*`, jetons `cb_...`)
  - Build frontend (`esbuild`), installation production (`bun install --production --frozen-lockfile`), test des `require()` serveur et contrôle de taille (`node_modules + public/dist` < 240 MiB, actuellement **~80 MiB**)
- `deploy.sh` : déploiement Cloud Run manuel de secours en une commande (build, pruning production, `gcloud alpha run deploy` avec les drapeaux requis, vérification `Ready: True`). Le déploiement normal est automatique (voir §4).

### Héritage conservé intact
- `index.html`, `manifest.webmanifest`, `sw.js`, `apps-script/` : ancienne coquille GitHub Pages / Google Apps Script laissée intacte.

---

## 4. Contraintes & points d’attention

- **Coûts & drapeaux Cloud Run** :
  - Ne pas exécuter `gcloud services enable` sans confirmation explicite.
  - Toujours déployer avec `--no-build --base-image=nodejs22 --run-upload --max=1 --no-cpu-boost` (via `./deploy.sh` ou GitHub Actions).
  - Pruner les `devDependencies` après `bun run build` pour rester sous la limite Cloud Run de **250 MiB** (`node_modules` de dev dépasse la limite).
  - Le déploiement automatique au push sur `main` (GitHub Actions + WIF/IAM) est **actif depuis le 2026-12-29** (#89 / PR #92 mergée) : chaque PR déploie un aperçu sur le service `courses-buenos-preview` (base de test), chaque merge sur `main` déploie la production. `deploy.sh` reste le secours manuel. Détail : `docs/ci-cloud-run.md`.
- **Firestore** :
  - Sur `agentTokens`, utiliser des requêtes mono-champ (`where('ownerEmail', '==', ...)` ou `where('tokenHash', '==', ...)`) et filtrer `active === true` en JavaScript pour ne dépendre d’aucun index composite.
  - Tout changement de `firestore.rules` doit être audité indépendamment (score ≥ 4/5) avant déploiement.
- **Sécurité & dépôt public** :
  - Ne jamais commiter `seed-data.json`, `.env*`, ni aucun jeton `cb_...` (même en exemple long — toujours écrire `cb_...`).
  - `.gcloudignore` exclut `/.github/`, `/deploy.sh`, `/src/`, `/apps-script/`, `/SUIVI.md`, `/AGENTS.md`, et les fichiers racine hérités.

---

## 5. Workflow GitHub obligatoire

1. Créer une **Issue** GitHub (étiquette `enhancement`, `bug`, `documentation` ou `question`, + `in-progress`).
2. Créer une **branche dédiée** depuis `main` (ex. `feat/<n>-<slug>`, `fix/<n>-<slug>`, `docs/<n>-<slug>`).
3. Vérifier la syntaxe, le build, l’hygiène et (si applicable) les règles Firestore.
4. Pousser la branche et ouvrir une **Pull Request** vers `main` (`Closes #<n>`).
5. Attendre le passage au vert de la **CI GitHub Actions** et du workflow **Aperçu PR (`courses-buenos-preview`)**, puis vérifier techniquement l’aperçu (`/api/health`, `401` sur routes protégées, marqueurs).
6. **Partager l’URL de la PR et de l’aperçu (`courses-buenos-preview`) à l’utilisateur et attendre son accord explicite avant de merger dans `main`** (sauf demande explicite contraire).
7. Après accord : **merger** la PR dans `main` (suppression de la branche et retrait du label `in-progress`).
8. Si le code applicatif a changé : le merge déclenche le **déploiement automatique** (workflow « Déploiement production ») ; vérifier son passage au vert et les endpoints en ligne (`/api/health`, routes protégées `401`, marqueurs HTML). `./deploy.sh` reste le secours manuel. Si `firestore.rules` a changé : déployer en production après audit ≥ 4/5, et sur la base de test via `scripts/deployer-regles-test.sh`.
9. **Mettre à jour ce fichier `SUIVI.md`** (révision Cloud Run, routes/contraintes, changelog).

---

## 6. Historique des évolutions

| Date | Issue / PR | Résumé |
| --- | --- | --- |
| 2026-12-29 | `#83` / PR `#84` | Migration complète Cloud Run + Firestore Enterprise (`courses-buenos-db`), migration des données Google Sheet, gestion des accès (admin & par événement), passerelle Agents IA (REST, OpenAPI 3.1, MCP), règles Firestore auditées (`4/5`). |
| 2026-12-29 | `#85` / PR `#86` | Mise en place de la CI GitHub Actions (`.github/workflows/ci.yml`) et du script de déploiement Starter Tier (`deploy.sh`). |
| 2026-12-29 | `#87` / PR `#88` | Déplacement de la gestion des jetons IA dans **👤 Mon compte** (`/api/account/agent-tokens`, isolation par compte, requêtes mono-champ) avec prompt IA intégré (Meta Muse/REST & Gemini/MCP). Déployé sur `courses-buenos-00006-b6t`. |
| 2026-12-29 | `#90` | Ajout de `SUIVI.md`, `AGENTS.md` (instructions auto-détectées) et mise à jour de `README.md` / `.gcloudignore`. |
| 2026-12-29 | `#89` / PR `#92` | Pipeline CI/CD Cloud Run **activé et prouvé** : facturation Blaze activée par Ludovic, budget d'alerte 5 €, base `courses-buenos-test`, compte de service `github-deployer` + WIF, variables GitHub ; aperçu vert sur la PR #92 (service `courses-buenos-preview`, isolation base de test vérifiée par `/api/health`), foyer de test initialisé par un seed minimal généré en CI, règles Firestore déployées sur la base de test (`scripts/deployer-regles-test.sh`, API Firebase Rules) ; PR mergée le 2026-12-29 → **premier déploiement production automatique réussi**, santé vérifiée. Détail : `docs/ci-cloud-run.md`. |
| 2026-12-29 | `#93` | Correctif recherche temps réel : `render` ajouté à la liste `Object.assign(window, …)` de `src/app.js` — les champs de recherche (`oninput`) l'appelaient sans qu'il soit exposé comme globale (module ES), d'où un `ReferenceError` à chaque frappe et une liste non filtrée pendant la saisie. Concerne les recherches articles, recettes et événements. Au passage, toutes ces recherches (et celle de l'overlay « chercher un article ») partagent la normalisation `findNorm`, étendue aux ligatures œ→oe et æ→ae : recherche insensible aux accents et au « e dans l'o », espaces de début/fin ignorés. PR `#94` mergée le 2026-12-29, déployée automatiquement sur `courses-buenos-00008-gjq`, vérifiée en production (bundle contrôlé, données intactes). |
| 2026-12-29 | `#97` / PR `#100` | Ergonomie (Lot 1) sur l’app principale et `/invite` : toast flottant `#msg` centré au-dessus des modales avec auto-disparition et action **Annuler** sur la mise à `0` d’un article (`setNb`), barres de recherche toujours visibles filtres repliés, filtres secondaires repliés par défaut sur mobile (`< 640 px`) avec mémorisation `localStorage`, menu `☰` conservé à côté du résumé compact sur Événements, bouton `Filtres` harmonisé avec compteur + bandeau `#filterSummary` + **Réinitialiser** et masqué sur Récap / détail recette, fermeture au clic extérieur et `Échap` sur toutes les modales, remplacement des 3 `window.confirm()` par `#confirmOverlay`, `safe-area-inset-bottom` sur `.sheet`, dynamique `#editItemSlot`/`#editSlot`, parité `/invite` (`findNorm`, exposition de `render`, `partie` sur `moveFoundItem`), badge `ajusté`, nettoyage (`Statut`, `#ingredientNbOverlay`, placeholders morts). Testé sur `courses-buenos-preview`, mergé et déployé automatiquement sur `courses-buenos-00010-lk8`, vérifié en production. |
| 2026-12-29 | `#98` / PR `#103` | Ergonomie (Lot 2) sur l’app principale : mode « En magasin » sur 📋 Récap (filtres par panier `Tous` / `Auchan` / `Leclerc` / `À répartir`, cochage sur place persisté en `localStorage`, barre de progression, toggle **Masquer pris / Afficher pris**, export Texte/PDF par rayon hors pris, barre flottante **Terminer les courses** en `writeBatch` avec décochage et resync auto des recettes entièrement prises), ajout rapide via bouton flottant `＋` (FAB) + bottom-sheets `#addCourseOverlay` / `#addRecetteOverlay` (en remplacement des formulaires de bas de liste) et création contextuelle **`＋ Créer « … »`** depuis la recherche avec pré-remplissage des filtres actifs, vue détail Recettes enrichie (badges `categorie` / `jour` / `occasion`, carte **📝 Préparation** lisible + lien vers `#eEtapes`, toggle **Écran allumé** Wake Lock API, lignes `.ingline` structurées sur 2 lignes sur mobile). Testé sur `courses-buenos-preview`, mergé dans `main` avec déploiement production automatique. |
| 2026-12-29 | `#99` / PR `#104` | Ergonomie (Lot 3) sur l’app principale et `/invite` : résilience hors-ligne (persistance IndexedDB Firestore `persistentLocalCache` + multi-onglets avec fallback, Service Worker App Shell network-first excluant `/api/*` et `/mcp`, cache local `/api/me` avec revalidation online, bandeau discret `#offlineBanner`), cartes Courses allégées (regroupement par rayon `.rayonhead` quand `Rayon = Tous`, notes visibles sur 2 lignes, sélecteur panier compact `—`, retrait de `✎` et `🗑` de la carte, édition au tap sur le texte et suppression via `#editOverlay` → `#confirmOverlay`), clarification Événements (barre `.quick` avec sélecteur de partie `#qEventPart`/`#qPart` et placeholder dynamique, bouton `＋` sur chaque `.parthead`, icône `.findbtn` passée en `📥`), pont **🍳 Importer une recette…** dans `#partOverlay` → `#importRecetteOverlay` (famille/admin uniquement, `writeBatch` avec gestion explicite de conflit : conserver par défaut / remplacer titre & préparation, déduplication et ajustement N personnes), confort desktop (`max-width: 820px` centré), squelettes de chargement avant premier snapshot, fondu de scroll horizontal sur `.chips`/`.trio`/`.chipsrow`, et barre d’onglets fixe en bas sur mobile (`< 640 px`). Déployé automatiquement sur `courses-buenos` après merge de la PR `#104`. |
| 2026-12-30 | `#105` | Mise à jour `AGENTS.md` / `SUIVI.md` (validation explicite sur aperçu PR `courses-buenos-preview` obligatoire avant merge) + ergonomie Événements & navigation : renommage en **Lia fait les courses** (`CACHE_NAME` `courses-buenos-shell-v2`), suppression de la barre fixe `<header>`, 5e onglet **👤 Moi** en bas à droite intégrant **⚙️ Administration** (et bouton `👤 Moi` sur le bandeau invité), bouton `Filtres` déplacé à droite de `Réinitialiser` sur Courses/Recettes et à droite de la 1re ligne sur Événements, popup d’ajout d’article événement (`#addEventItemOverlay`) déclenchée uniquement par `＋` en bout de ligne de repas/catégorie (suppression de `.quick`), parties Entrée/Plat/Dessert rétractables, refonte de `#findOverlay` (icône SVG transfert claire, titre `Déplacer vers …`, en-tête/recherche fixes compacts, déplacement partiel si quantité > 1, récap + Annuler/Enregistrer fixes en bas, routes backend `move-batch` pour `event_guest` et `/invite`), et gestion unifiée du bouton Retour (`popstate` + `MutationObserver`) pour toutes les popups (26 sur l’app, 12 sur `/invite`). **En attente de validation sur aperçu PR.** |
| 2026-12-30 | `#108` `#109` `#110` `#111` `#112` | **Quantités structurées, pop-up article, étapes HTML, mode cuisine, bannière de mise à jour** (une seule PR, à la demande de Ludovic) : (#109) champs `qteNombre`/`qteUnite` sur les articles (unité en liste contrôlée alignée sur les ingrédients + paquet/sachet/tranche), libellé `quantite` composé automatiquement, formulaires ajout/édition en nombre + unité, affichage liste/récap et API agents alignés, règles Firestore étendues aux deux champs en option — migration des données existantes traitée séparément après validation du rapport d'analyse (151/157 libellés convertibles automatiquement, 6 cas à arbitrer) ; (#108) pop-up d'édition d'article : champ « Nb à acheter » remplacé par un stepper +/− horizontal en haut à droite (écriture immédiate via `setNb`), notes en `<textarea>` étirable — et nettoyage des notes de production appliqué le même jour via l'API (122 vidées, 18 réécrites « préférence seule », 1 conservée) ; (#111) déroulement des recettes rendu par étapes numérotées avec mise en forme HTML assainie (liste blanche, aperçu en direct dans l'édition) ; (#110) mode cuisine plein écran `#cookOverlay` (ingrédients cochables, étapes tappables, Wake Lock existant, état en `localStorage`) ; (#112) route `/api/version` (révision Cloud Run) relue toutes les 5 min et au retour au premier plan par l'app et `/invite` : la bannière « Nouvelle version disponible » existante s'affiche enfin quand un déploiement a eu lieu. **Validé par Ludovic le 2026-12-30 et fusionné (PR #113)** ; règles de production à publier via `scripts/deployer-regles-test.sh` avec `DB=courses-buenos-db`. Retours de test du 2026-12-30 intégrés : espaces préservés autour des balises en ligne, titres `<h4>` = sections non numérotées, découpage en étapes par ligne, **éditeur visuel (WYSIWYG)** du déroulement (bascule texte/visuel, barre Section/Gras/Italique/Liste), stepper de portions du mode cuisine aligné sur celui de la fiche, lignes d'ingrédients compactées (cuisine et fiche). |
| 2026-12-30 | `#115` | **Revue des unités** (décision de Ludovic, page de revue conserver/supprimer) : référentiels réduits de 20 à 11 unités articles / 10 ingrédients — retirées : gousse, lamelle, bocal, botte, pincée, noisette, laitue, pain, paquet, sachet ; ajoutée : **boîte**. Données déjà basculées via l'API : 17 ingrédients (gousse → « Gousse d'ail » dans le nom, pincée → « Pincée de … » dans le nom, botte/bocal/laitue/pain → pièce, noisette de beurre → 0,8 g/pers) et article « Noix de muscade » renommé « Pincée de noix de muscade ». Les articles suivront lors de la migration des quantités (thé vert → 1 boîte). |
| 2026-12-30 | `#114` | **Fin du chantier quantités + outillage** : migration des quantités des articles terminée via l'API (156 écritures, vérifiées par relecture indépendante : 156 articles structurés, 0 unité hors référentiel `#115`, Œufs de caille « 3 par personne » volontairement non migré) ; règles Firestore de **production** publiées par Ludovic (`DB=courses-buenos-db`, via Cloud Shell) ; verdict de `scripts/deployer-regles-test.sh` rendu générique (« la base $DB ») ; règle « unité inconnue » posée par Ludovic (le mot de l'unité passe dans le nom de l'article ou de l'ingrédient, sans unité — ex. « Sachet de salade ») ajoutée au prompt généré pour les agents IA (variantes Muse et Gemini, portée complète) et transmise à Cyrius, Scilly et Marcy. |
| 2026-12-30 | `#118` `#119` `#120` `#121` `#122` | **Semainier familial + événements alignés** (une seule PR, à la demande de Ludovic) : (#118) modèle Firestore `planningMeals` (date, type parmi Petit déjeuner/Brunch/Midi/Goûter/Dîner, ordre) et `planningPlacements` (recetteId, personnes, aAcheter, ordre, date dénormalisée vérifiée égale à celle du repas), référentiel `mealTypes` exposé par `/api/agent/me`, règles étendues (listes blanches, fail-closed, FK vérifiées y compris `blocId` des articles d'événement — audit indépendant **4/5**, corrections de l'audit intégrées) ; (#119) endpoints REST + outils MCP du planning (lecture par plage, CRUD repas/placements, déplacement), récap **cumulatif** (placements cochés × personnes du placement ajoutés aux recettes cochées du catalogue, sans dédoublonnage), OpenAPI et prompt agents (Muse + Gemini) documentant le semainier avec la consigne « recettes de la semaine → placer dans le calendrier » ; (#120) onglet Recettes : bascule **Liste/Calendrier** mémorisée, jours rétractés avec résumé, aujourd'hui déplié et scrollé, fenêtre −7 j/+15 j extensible aux deux bords, bouton flottant « Aujourd'hui » ; (#121) ajout de repas/recettes (personnes par défaut = dernier utilisé, 4 au départ), tri par catégorie puis ▲▼, coches par recette et par journée, dialogue « Déplacer vers… », fiche recette depuis un placement avec mode cuisine au nombre du placement, mention « planifiée le… » sur la fiche, avertissement à la suppression d'une recette listant ses placements futurs + nettoyage des placements ; (#122) événements : blocs recette (`eventRecipeBlocks`, multiples par créneau, rétractables, déplaçables inter-repas/inter-jours, import d'ingrédients), fin du choix fixe Midi/Soir — **mapping Soir→Dîner dans le code uniquement** (lecture/écriture, titres stockés en Midi/Soir, flux invités serveur inchangés), anciens titres affichés comme pseudo-blocs convertibles, aucun contenu existant perdu. **En attente de validation sur aperçu PR** ; règles de la base de test à publier par Ludovic via `scripts/deployer-regles-test.sh` (`DB=courses-buenos-test`, `RULES_URL` = `firestore.rules` de la branche) avant les tests d'interface. **Retours de test de Ludovic intégrés ensuite** : (prod) bouton ＋ d'ajout d'article cassé depuis #109 — `openAddCourse()` référençait encore le champ `nQuantite` supprimé du formulaire (TypeError avant l'ouverture de l'overlay ; « Créer » de la recherche touché aussi), corrigé (`nQteNombre`/`nQteUnite`) ; (semainier) retour en vue calendrier restauré sur le dernier jour consulté (ancre de scroll persistée, fenêtre recentrée si besoin) au lieu de repartir en haut, bascule Liste/Calendrier épinglée (sticky) pendant le défilement, lignes de placement sans boutons (case « à acheter » tout à gauche ; personnes, déplacer et retirer vivent dans la fiche recette ouverte au tap) ; (événements) repas du jour affichés en sections rétractables — rétractées par défaut, noms des recettes visibles — au lieu des chips de filtre, ＋ d'ajout de recette sur la ligne de la date (choix du repas, créé au besoin), déplacement d'un bloc en deux temps (jour puis repas, repas d'origine présélectionné), retrait de l'« échanger avec un autre » du récap orga ; (bonus) glisser-déposer tactile (appui long, pointer events) des placements du calendrier et des blocs recette des événements, dépôt sur un autre repas ou un autre jour, annulation propre hors cible. **Deuxième série de retours (même jour)** : bouton « Aujourd'hui » recalé sur la ligne de date (décalage dynamique = hauteur réelle de l'en-tête épinglé, cible commune avec la restauration d'ancre ; `scrollIntoView` laissait la ligne de date sous l'en-tête) ; bascule Liste/Calendrier déplacée dans l'en-tête épinglé (`.sticky`), toujours au-dessus des filtres dans les deux vues et visible filtres repliés ; fiche recette allégée — l'en-tête ne répète plus ni la catégorie (déjà portée par l'icône) ni les « planifiée le… », le bouton « Cuisiner pour N (placement) » disparaît de la barre d'actions (reste « 🍳 Cuisiner », « ＋ » nouvel ingrédient en icône seule, « Écran allumé » en icône seule), et la carte « Dans le semainier » devient une section sans titre : une ligne par placement, boutons icônes compacts, dont un 🍳 propre à chaque placement (au nombre de personnes du placement) et, sur la ligne du placement d'origine, personnes/déplacer/retirer en icônes ; pop-ups d'ajout et de déplacement du calendrier et des événements centrées à l'écran (`.overlay.center`) au lieu d'être collées en bas ; repas fraîchement créé : le jour est déplié avant l'écriture (le snapshot local re-rendait le jour replié, le repas n'apparaissait qu'en résumé, sans son ＋ d'ajout de recette). |
