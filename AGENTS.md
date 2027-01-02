# Instructions projet — Lia fait tes repas (ex « Lia fait les courses » / « Courses — Famille Bueno »)

Avant toute analyse ou modification dans ce dépôt, **lis d’abord [`SUIVI.md`](./SUIVI.md)** : il contient l’architecture, les URLs actives, la configuration Google Cloud / Firebase, les contraintes connues et l’historique des évolutions.

## Règles impératives

1. **Workflow GitHub obligatoire (avec validation sur aperçu PR avant merge)** :
   - Ne jamais pousser directement sur `main`.
   - Pour chaque modification : **Issue** → **branche dédiée depuis `main`** → **Pull Request** (`Closes #<n>`) → **CI GitHub Actions + aperçu PR (`courses-buenos-preview`) verts** → **partage du lien d’aperçu et validation explicite de l’utilisateur** → **merge dans `main`** (suppression de la branche).
   - **Ne jamais merger dans `main` sans l’accord explicite de l’utilisateur après lui avoir proposé le lien d’aperçu (`courses-buenos-preview`)**, sauf demande explicite contraire de sa part.
2. **Déploiement (CI/CD actif & secours manuel)** :
   - Projet GCP `reflected-processor-r3zd3` (**Blaze**, budget d’alerte 5 €), région `europe-west1`.
   - Déploiement automatique via GitHub Actions (détail dans [`docs/ci-cloud-run.md`](./docs/ci-cloud-run.md)) :
     - À chaque PR : aperçu sur `courses-buenos-preview` (base Firestore `courses-buenos-test`).
     - À chaque merge sur `main` : production sur `courses-buenos` (base Firestore `courses-buenos-db`).
   - `./deploy.sh` reste le secours manuel (toujours garder `--no-build --base-image=nodejs22 --run-upload --max=1 --no-cpu-boost`, et pruner les `devDependencies` pour rester sous 240 MiB).
   - Ne pas exécuter `gcloud services enable` sans confirmation explicite de l’utilisateur.
   - Si `firestore.rules` est modifié : audit indépendant obligatoire (score ≥ 4/5) avant déploiement sur la production et sur la base de test (`scripts/deployer-regles-test.sh`).
   - Vérifier en ligne après chaque déploiement (aperçu comme production) : `/api/health`, statuts `401` sur routes protégées, marqueurs HTML/CSS/bundle.
3. **Hygiène du dépôt public** :
   - Ne jamais commiter de données personnelles, `seed-data.json`, `.env*`, ni aucun jeton `cb_...` (ne pas mettre de faux jeton long qui déclencherait le filtre CI).
   - Laisser les fichiers hérités (`index.html`, `manifest.webmanifest`, `sw.js`, `apps-script/`) intacts sauf demande explicite.
4. **Firestore** :
   - Sur la collection `agentTokens`, conserver des requêtes mono-champ (filtrer `active === true` côté JavaScript) pour éviter tout index composite.
5. **Tenue à jour du suivi** :
   - Après chaque évolution significative ou déploiement, mettre à jour [`SUIVI.md`](./SUIVI.md) (révision Cloud Run active, nouvelles routes/contraintes, tableau d’historique).
6. **Langue** :
   - Répondre et rédiger les Issues / PRs / docs projet en français.
