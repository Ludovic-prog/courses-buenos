#!/usr/bin/env bash
# Activation du pipeline CI/CD Courses — à exécuter dans Cloud Shell.
# Idempotent : peut être relancé sans danger, chaque étape déjà faite est ignorée.
# Termine par un récapitulatif de vérification.
# (L'activation de l'API Budgets est nécessaire en Blaze ; l'ancienne
# interdiction "gcloud services enable" ne valait que pour le Starter Tier.)

PROJECT=reflected-processor-r3zd3

echo "== 0) APIs nécessaires à l'authentification fédérée (WIF) =="
# Sur ce projet issu du Starter Tier, plusieurs APIs sont désactivées par
# défaut ; sans iamcredentials, le déploiement CI échoue au rafraîchissement
# des jetons (constaté le 2026-12-29 sur le premier test d'aperçu).
gcloud services enable iamcredentials.googleapis.com sts.googleapis.com \
  cloudresourcemanager.googleapis.com --project="$PROJECT"
echo ""

NUMBER=$(gcloud projects describe "$PROJECT" --format='value(projectNumber)')
BILLING=$(gcloud billing projects describe "$PROJECT" --format='value(billingAccountName)' | sed 's|billingAccounts/||')
SA=github-deployer@$PROJECT.iam.gserviceaccount.com
echo "Projet $PROJECT (n° $NUMBER) — facturation : $BILLING — SA : $SA"
echo ""

echo "== 1) Budget d'alerte de 5 EUR =="
gcloud services enable billingbudgets.googleapis.com --project="$PROJECT"
gcloud billing budgets create --billing-account="$BILLING" \
  --display-name="Alerte-Courses-5-EUR" \
  --budget-amount=5 \
  --threshold-rule=percent=0.5 --threshold-rule=percent=0.9 --threshold-rule=percent=1.0 \
  --filter-projects="projects/$PROJECT" \
  || echo "(budget : déjà créé ou erreur ci-dessus — vérifier au récapitulatif)"
echo ""

echo "== 2) Base Firestore de test =="
gcloud firestore databases create --database=courses-buenos-test \
  --location=europe-west1 --type=firestore-native --project="$PROJECT" \
  || gcloud firestore databases create --database=courses-buenos-test \
       --location=europe-west1 --type=firestore-native --edition=standard --project="$PROJECT" \
  || echo "(base de test : déjà créée ou erreur ci-dessus — vérifier au récapitulatif)"
echo ""

echo "== 3) Compte de service de déploiement =="
gcloud iam service-accounts create github-deployer \
  --display-name=GitHubActionsCourses --project="$PROJECT" \
  || echo "(compte de service : déjà créé)"
gcloud projects add-iam-policy-binding "$PROJECT" \
  --member="serviceAccount:$SA" --role="roles/run.admin" --condition=None
gcloud projects add-iam-policy-binding "$PROJECT" \
  --member="serviceAccount:$SA" --role="roles/storage.admin" --condition=None
gcloud iam service-accounts add-iam-policy-binding \
  "$NUMBER-compute@developer.gserviceaccount.com" \
  --member="serviceAccount:$SA" --role="roles/iam.serviceAccountUser" --project="$PROJECT"
echo ""

echo "== 4) Workload Identity Federation =="
gcloud iam workload-identity-pools create github \
  --location=global --display-name=GitHubActions --project="$PROJECT" \
  || echo "(pool : déjà créé)"
gcloud iam workload-identity-pools providers create-oidc github-actions \
  --workload-identity-pool=github --location=global \
  --issuer-uri="https://token.actions.githubusercontent.com" \
  --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository" \
  --attribute-condition="assertion.repository=='Ludovic-prog/courses-buenos'" \
  --project="$PROJECT" \
  || echo "(provider : déjà créé)"
gcloud iam service-accounts add-iam-policy-binding "$SA" \
  --role="roles/iam.workloadIdentityUser" \
  --member="principalSet://iam.googleapis.com/projects/$NUMBER/locations/global/workloadIdentityPools/github/attribute.repository/Ludovic-prog/courses-buenos" \
  --project="$PROJECT"
echo ""

echo "================ RÉCAPITULATIF ================"
echo "-- Budgets du compte de facturation :"
gcloud billing budgets list --billing-account="$BILLING" --format='value(displayName, budgetFilter.projects)' 2>/dev/null || echo "  (illisible)"
echo "-- Bases Firestore du projet :"
gcloud firestore databases list --project="$PROJECT" --format='value(name, locationId)' 2>/dev/null || echo "  (illisible)"
echo "-- Compte de service :"
gcloud iam service-accounts describe "$SA" --project="$PROJECT" --format='value(email)' 2>/dev/null || echo "  ABSENT"
echo "-- Pool WIF :"
gcloud iam workload-identity-pools describe github --location=global --project="$PROJECT" --format='value(name, state)' 2>/dev/null || echo "  ABSENT"
echo "-- Provider WIF :"
gcloud iam workload-identity-pools providers describe github-actions \
  --workload-identity-pool=github --location=global --project="$PROJECT" \
  --format='value(name, state)' 2>/dev/null || echo "  ABSENT"
echo ""
echo "=== Variables GitHub (Settings → Secrets and variables → Actions → Variables) ==="
echo "WIF_PROVIDER        = projects/$NUMBER/locations/global/workloadIdentityPools/github/providers/github-actions"
echo "WIF_SERVICE_ACCOUNT = $SA"
