# Instructions projet — Courses — Famille Bueno

Avant toute analyse ou modification dans ce dépôt, **lis d’abord [`SUIVI.md`](./SUIVI.md)** : il contient l’architecture, les URLs actives, la configuration Google Cloud / Firebase Starter Tier, les contraintes connues et l’historique des évolutions.

## Règles impératives

1. **Workflow GitHub obligatoire** :
   - Ne jamais pousser directement sur `main`.
   - Pour chaque modification : **Issue** → **branche dédiée depuis `main`** → **Pull Request** (`Closes #<n>`) → **CI GitHub Actions verte** → **merge dans `main`** (suppression de la branche).
2. **Déploiement après merge** (sauf changement purement documentaire) :
   - Déployer sur Cloud Run via `./deploy.sh` (projet `reflected-processor-r3zd3`, région `europe-west1`, service `courses-buenos`).
   - Projet en **Starter Tier gratuit** : ne jamais exécuter `gcloud services enable`, toujours garder `--no-build --base-image=nodejs22 --run-upload --max=1 --no-cpu-boost`, et pruner les `devDependencies` pour rester sous 250 MiB.
   - Si `firestore.rules` est modifié : audit indépendant obligatoire (score ≥ 4/5) avant déploiement.
   - Vérifier en ligne après déploiement (`/api/health`, statuts `401` sur routes protégées, marqueurs HTML).
3. **Hygiène du dépôt public** :
   - Ne jamais commiter de données personnelles, `seed-data.json`, `.env*`, ni aucun jeton `cb_...` (ne pas mettre de faux jeton long qui déclencherait le filtre CI).
   - Laisser les fichiers hérités (`index.html`, `manifest.webmanifest`, `sw.js`, `apps-script/`) intacts sauf demande explicite.
4. **Firestore** :
   - Sur la collection `agentTokens`, conserver des requêtes mono-champ (filtrer `active === true` côté JavaScript) pour éviter tout index composite.
5. **Tenue à jour du suivi** :
   - Après chaque évolution significative ou déploiement, mettre à jour [`SUIVI.md`](./SUIVI.md) (révision Cloud Run active, nouvelles routes/contraintes, tableau d’historique).
6. **Langue** :
   - Répondre et rédiger les Issues / PRs / docs projet en français.
