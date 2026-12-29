# CI/CD Cloud Run — aperçus de PR et déploiement automatique

Ticket #89. Préparé par Lia, **rien n'est activé côté Google** : les deux workflows
restent inactifs tant que l'étape « Mise en service » ci-dessous n'a pas été faite.

> **Bloquant levé le 2026-12-29** : le projet `reflected-processor-r3zd3` était
> en Starter Tier gratuit, sans facturation — niveau sur lequel ni Workload
> Identity Federation ni les comptes de service IAM ne sont disponibles.
> Ludovic a activé la facturation (passage en Blaze) le 2026-12-29 : la
> « Mise en service » ci-dessous est désormais applicable. Tant qu'elle n'est
> pas terminée, les workflows restent inactifs et le déploiement reste manuel
> via `./deploy.sh` après chaque merge, comme le prévoit `AGENTS.md`.

## État d'activation (2026-12-29)

- [x] Facturation activée (Blaze) par Ludovic.
- [x] Budget d'alerte 5 € créé (en double exemplaire identique — le script
  n'est pas idempotent sur ce point, sans conséquence ; un exemplaire peut
  être supprimé dans la console Facturation).
- [x] Base Firestore `courses-buenos-test` créée (europe-west1).
- [x] Compte de service `github-deployer` + rôles, pool WIF `github` et
  provider `github-actions` créés et vérifiés (récapitulatif Cloud Shell).
- [x] APIs `iamcredentials`, `sts`, `cloudresourcemanager` activées
  (étape 0 du script — sans `iamcredentials`, le déploiement CI échouait
  au rafraîchissement des jetons).
- [x] Variables GitHub `WIF_PROVIDER` et `WIF_SERVICE_ACCOUNT` créées.
- [x] Test d'aperçu concluant sur la PR #92 (2026-12-29) : workflow vert,
  service `courses-buenos-preview` déployé, URL postée en commentaire de PR
  (https://courses-buenos-preview-kgeen4rx5q-ew.a.run.app), `/api/health`
  répond 200 avec `seeded:false` (base de test) contre `seeded:true` en
  production — l'isolation est prouvée.
- [x] Domaine de l'aperçu ajouté aux domaines autorisés Firebase Auth
  (connexion Google vérifiée sur l'aperçu le 2026-12-29).
- [x] Règles Firestore déployées sur la base de test
  (`scripts/deployer-regles-test.sh`) — sans elles, le navigateur reçoit
  `permission-denied`, affiché « accès révoqué » par l'application.
  À relancer si `firestore.rules` évolue.
- [x] Premier déploiement production automatique : merge de la PR #92 le
  2026-12-29, workflow « Déploiement production » vert, `/api/health`
  de production vérifié (200, `seeded:true`).

## Ce qui est en place

| Fichier | Rôle |
|---|---|
| `.github/workflows/deploy-prod.yml` | À chaque push sur `main` : build identique à `deploy.sh`, puis déploiement du service `courses-buenos` (production). |
| `.github/workflows/preview.yml` | À chaque pull request (création ou mise à jour) : même build, déployé sur un service dédié `courses-buenos-preview` branché sur la base Firestore de test, URL postée en commentaire de la PR. |

Les deux workflows répliquent la méthode de `deploy.sh` à l'identique :
vérification syntaxe, `bun install --frozen-lockfile`, `bun run build`,
`bun install --production --frozen-lockfile`, puis
`gcloud alpha run deploy --source . --no-build --base-image=nodejs22 --run-upload`,
mêmes options (`--allow-unauthenticated`, `--max-instances=1`, `--no-cpu-boost`),
même projet (`reflected-processor-r3zd3`), même région (`europe-west1`).
Le garde-fou de `deploy.sh` est repris : présence de `seed-data.json` = déploiement refusé.

## Pourquoi un service d'aperçu dédié plutôt qu'un tag par PR

Cloud Run permet des URL par tag de révision (`https://pr-89---…run.app`), mais chaque
nouveau tag crée un nouveau sous-domaine, et la connexion Google (Firebase Auth)
exige que chaque domaine soit autorisé explicitement dans la console. Il faudrait
donc une manipulation par PR. Le service `courses-buenos-preview` a **une URL stable**,
autorisée une seule fois. Conséquence assumée : un seul aperçu à la fois — une
deuxième PR ouverte écrase l'aperçu de la première. Pour le rythme de ce projet
(une évolution à la fois), c'est le bon compromis.

## Isolation des données

- Le workflow d'aperçu remplace, **dans le workspace CI uniquement**,
  `firestoreDatabaseId` par `courses-buenos-test` dans `firebase-applet-config.json`
  avant le build. Le client (bundlé par esbuild) et le serveur lisent ce même fichier :
  tout l'aperçu travaille donc sur la base de test. Le fichier commité n'est jamais modifié.
- La base de test démarre vide : à la première connexion sur l'aperçu, se connecter
  avec le compte Google de Ludovic et ré-ajouter les membres dans l'administration
  si besoin. Les jetons agents de la production ne fonctionnent pas sur l'aperçu
  (et inversement) : générer des jetons de test dans l'administration de l'aperçu
  si l'API doit y être testée.
- La production n'est jamais touchée par une PR : seul un push sur `main` déploie
  le service `courses-buenos`.

## Mise en service (une fois, côté Google — à faire par Ludovic)

**Prérequis : facturation activée sur le projet** — fait le 2026-12-29
(passage en Blaze). Penser aussi à créer un budget d'alerte (par exemple 5 €)
dans Facturation → Budgets et alertes : Blaze facture les dépassements de
quotas au lieu de les bloquer, et aucun plafond dur n'existe.

### 1. Créer la base Firestore de test

Dans la console Firebase du projet `reflected-processor-r3zd3` :
Firestore Database → créer une base nommée `courses-buenos-test`,
**dans la même région que `courses-buenos-db`**.

Équivalent gcloud (adapter `--location` à celle de `courses-buenos-db`) :

```bash
gcloud firestore databases create --database=courses-buenos-test \
  --location=<région de courses-buenos-db> --type=firestore-native \
  --project=reflected-processor-r3zd3
```

### 2. Créer le compte de service de déploiement

```bash
PROJECT=reflected-processor-r3zd3
gcloud iam service-accounts create github-deployer \
  --display-name="Déploiement GitHub Actions Courses" --project=$PROJECT

SA=github-deployer@$PROJECT.iam.gserviceaccount.com
gcloud projects add-iam-policy-binding $PROJECT \
  --member="serviceAccount:$SA" --role="roles/run.admin"
gcloud projects add-iam-policy-binding $PROJECT \
  --member="serviceAccount:$SA" --role="roles/storage.admin"
gcloud iam service-accounts add-iam-policy-binding \
  $(gcloud projects describe $PROJECT --format='value(projectNumber)')-compute@developer.gserviceaccount.com \
  --member="serviceAccount:$SA" --role="roles/iam.serviceAccountUser" \
  --project=$PROJECT
```

(`roles/iam.serviceAccountUser` permet au déployeur d'exécuter les services avec le
compte de service d'exécution par défaut, celui qui fait déjà tourner la production.)

### 3. Créer le fournisseur Workload Identity Federation (aucune clé à stocker)

```bash
PROJECT=reflected-processor-r3zd3
NUMBER=$(gcloud projects describe $PROJECT --format='value(projectNumber)')

gcloud iam workload-identity-pools create github \
  --location=global --display-name="GitHub Actions" --project=$PROJECT

gcloud iam workload-identity-pools providers create-oidc github-actions \
  --workload-identity-pool=github --location=global \
  --issuer-uri="https://token.actions.githubusercontent.com" \
  --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository" \
  --attribute-condition="assertion.repository=='Ludovic-prog/courses-buenos'" \
  --project=$PROJECT

gcloud iam service-accounts add-iam-policy-binding \
  github-deployer@$PROJECT.iam.gserviceaccount.com \
  --role="roles/iam.workloadIdentityUser" \
  --member="principalSet://iam.googleapis.com/projects/$NUMBER/locations/global/workloadIdentityPools/github/attribute.repository/Ludovic-prog/courses-buenos" \
  --project=$PROJECT
```

### 4. Déclarer les deux variables dans GitHub

Dépôt `Ludovic-prog/courses-buenos` → Settings → Secrets and variables → Actions → **Variables** :

| Variable | Valeur |
|---|---|
| `WIF_PROVIDER` | `projects/1054502956145/locations/global/workloadIdentityPools/github/providers/github-actions` |
| `WIF_SERVICE_ACCOUNT` | `github-deployer@reflected-processor-r3zd3.iam.gserviceaccount.com` |

Tant que `WIF_PROVIDER` est absente, les jobs sont ignorés proprement
(les PR ne passent pas au rouge). Dès qu'elle existe, les workflows deviennent actifs.

### 5. Après le premier déploiement d'aperçu

Le commentaire de la PR donne l'URL du service `courses-buenos-preview`.
Ajouter son domaine dans Firebase → Authentication → Paramètres → Domaines autorisés,
pour que la connexion Google fonctionne sur l'aperçu. À ne faire qu'une fois.

## Usage au quotidien

- Ouvrir une PR → l'aperçu se déploie (ou se met à jour) et son URL arrive en commentaire.
- Tester sur l'aperçu (données de test), ajuster, puis merger → la production se déploie toute seule.
- Un push direct sur `main` déploie aussi la production : la PR reste la voie normale.
- Coût : les deux services sont plafonnés à 1 instance et retombent à zéro au repos ;
  l'aperçu ne coûte pratiquement rien hors tests.

## Limites connues

- Un seul aperçu partagé (voir plus haut).
- La base de test n'est pas une copie de la production : pour tester une migration
  de données, l'alimenter à la main ou via l'API de l'aperçu.
- `deploy.sh` reste utilisable en secours manuel, inchangé.

## Annexe — Tout-en-un Cloud Shell (étapes 1 à 4 en un seul collage)

Version recommandée : le script `scripts/activation-cloud-shell.sh` du dépôt,
idempotent et auto-vérifiant, en une seule commande dans Cloud Shell :
`bash <(curl -sL https://raw.githubusercontent.com/Ludovic-prog/courses-buenos/ci/89-cloud-run-pipeline/scripts/activation-cloud-shell.sh)`
(exécuté avec succès le 2026-12-29). Le bloc équivalent, à coller dans
[console.cloud.google.com](https://console.cloud.google.com) via **Cloud Shell**
(icône terminal en haut à droite), reste ci-dessous pour référence. Il crée le budget d'alerte, la base de test, le compte de
service et la fédération d'identité, puis affiche les deux valeurs à reporter
dans les variables GitHub (étape 4 de la mise en service). Si une commande
répond « already exists », c'est sans gravité : passer à la suite.

```bash
PROJECT=reflected-processor-r3zd3
NUMBER=$(gcloud projects describe $PROJECT --format='value(projectNumber)')
BILLING=$(gcloud billing projects describe $PROJECT --format='value(billingAccountName)' | sed 's|billingAccounts/||')
echo "Projet $PROJECT (n° $NUMBER) — facturation : $BILLING"

# 1) Budget d'alerte de 5 € sur ce projet
gcloud billing budgets create --billing-account=$BILLING \
  --display-name="Courses — alerte 5 €" \
  --budget-amount=5 \
  --threshold-rule=percent=0.5 --threshold-rule=percent=0.9 --threshold-rule=percent=1.0 \
  --filter-projects=projects/$PROJECT

# 2) Base Firestore de test (si refus : réessayer avec --edition=standard)
gcloud firestore databases create --database=courses-buenos-test \
  --location=europe-west1 --type=firestore-native --project=$PROJECT

# 3) Compte de service de déploiement
gcloud iam service-accounts create github-deployer \
  --display-name="Déploiement GitHub Actions Courses" --project=$PROJECT
SA=github-deployer@$PROJECT.iam.gserviceaccount.com
gcloud projects add-iam-policy-binding $PROJECT \
  --member="serviceAccount:$SA" --role="roles/run.admin" --condition=None
gcloud projects add-iam-policy-binding $PROJECT \
  --member="serviceAccount:$SA" --role="roles/storage.admin" --condition=None
gcloud iam service-accounts add-iam-policy-binding \
  $NUMBER-compute@developer.gserviceaccount.com \
  --member="serviceAccount:$SA" --role="roles/iam.serviceAccountUser" --project=$PROJECT

# 4) Workload Identity Federation (accès GitHub Actions, sans clé)
gcloud iam workload-identity-pools create github \
  --location=global --display-name="GitHub Actions" --project=$PROJECT
gcloud iam workload-identity-pools providers create-oidc github-actions \
  --workload-identity-pool=github --location=global \
  --issuer-uri="https://token.actions.githubusercontent.com" \
  --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository" \
  --attribute-condition="assertion.repository=='Ludovic-prog/courses-buenos'" \
  --project=$PROJECT
gcloud iam service-accounts add-iam-policy-binding $SA \
  --role="roles/iam.workloadIdentityUser" \
  --member="principalSet://iam.googleapis.com/projects/$NUMBER/locations/global/workloadIdentityPools/github/attribute.repository/Ludovic-prog/courses-buenos" \
  --project=$PROJECT

echo ""
echo "=== Variables GitHub (Settings → Secrets and variables → Actions → Variables) ==="
echo "WIF_PROVIDER        = projects/$NUMBER/locations/global/workloadIdentityPools/github/providers/github-actions"
echo "WIF_SERVICE_ACCOUNT = $SA"
```

Après le premier déploiement d'aperçu, vérifier que les règles Firestore de la
base de test sont bien celles du dépôt (`firestore.rules` s'applique par base) :
l'aperçu lit Firestore depuis le navigateur, donc sans règles déployées sur
`courses-buenos-test`, l'affichage restera vide même si l'API agents répond.
