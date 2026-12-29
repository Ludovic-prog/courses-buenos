# Courses — Famille Bueno

Application familiale de gestion des courses, recettes et événements, hébergée sur **Google Cloud Run** avec **Firebase Auth** et **Firestore Enterprise** (Starter Tier).

- **Application en ligne** : https://courses-buenos.cloud.run
- **Page invité (par code)** : https://courses-buenos.cloud.run/invite
- **OpenAPI Agents IA** : https://courses-buenos.cloud.run/api/agent/openapi.json
- **Serveur MCP distant** : `POST https://courses-buenos.cloud.run/mcp`
- **Suivi technique & historique du projet** : voir [`SUIVI.md`](./SUIVI.md)

## Points clés

- **Aucune donnée personnelle ni secret** n’est stocké dans ce dépôt public (`seed-data.json`, `.env*` et jetons sont exclus et contrôlés par la CI).
- **Accès par compte** : gestion globale des membres (admin), invités par événement (`☰` → Personnes autorisées), et partage par code (`/invite`).
- **Agents IA par compte** : dans **👤 Mon compte**, chaque utilisateur peut générer/révoquer ses propres jetons et copier un prompt prêt à l’emploi (**Meta Muse / API REST** ou **Gemini / MCP**).
- **CI** : `.github/workflows/ci.yml` vérifie syntaxe, JSON, hygiène, build frontend (`esbuild`) et taille de l’archive production à chaque PR et push sur `main`.
- **Déploiement** : exécuter `./deploy.sh` (Cloud Run Starter Tier, région `europe-west1`).

## Fichiers hérités

Les fichiers racine `index.html`, `manifest.webmanifest`, `sw.js` ainsi que `apps-script/` correspondent à l’ancienne version GitHub Pages / Google Apps Script, conservée intacte.
