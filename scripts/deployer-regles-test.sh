#!/usr/bin/env bash
# Déploie les règles Firestore du dépôt (firestore.rules) sur une base du
# projet : base de test courses-buenos-test par défaut, ou base cible via la
# variable DB (ex. DB=courses-buenos-db pour la production).
# À exécuter dans Cloud Shell (compte propriétaire du projet).
# Nécessaire car les règles sont propres à chaque base : une base créée vide
# refuse les lectures du navigateur (permission-denied), ce que l'application
# affiche comme « accès révoqué ».
#
# Forme des appels vérifiée dans le document de découverte officiel de
# l'API Firebase Rules (firebaserules.googleapis.com/$discovery/rest) :
# - création de release : POST projects/{p}/releases, corps = Release nu ;
# - mise à jour : PATCH avec un corps UpdateReleaseRequest
#   { "release": {...}, "updateMask": "rulesetName" }.

PROJECT=reflected-processor-r3zd3
DB=${DB:-courses-buenos-test}
API=https://firebaserules.googleapis.com/v1/projects/$PROJECT
RELEASE="projects/$PROJECT/releases/cloud.firestore/$DB"
# Source des règles : branche main par défaut, surchargeable (ex. branche de PR
# avant merge) : RULES_URL=<url raw du firestore.rules> bash deployer-regles-test.sh
RULES_URL=${RULES_URL:-https://raw.githubusercontent.com/Ludovic-prog/courses-buenos/main/firestore.rules}

gcloud services enable firebaserules.googleapis.com --project="$PROJECT"
TOKEN=$(gcloud auth print-access-token)

echo "== Téléchargement des règles : $RULES_URL =="
curl -sL -o /tmp/firestore.rules "$RULES_URL"
wc -l /tmp/firestore.rules

echo "== Création du ruleset =="
python3 - << 'PYEOF' > /tmp/ruleset.json
import json
content = open('/tmp/firestore.rules', encoding='utf-8').read()
print(json.dumps({"source": {"files": [{"name": "firestore.rules", "content": content}]}}))
PYEOF
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "X-Goog-User-Project: $PROJECT" -H "Content-Type: application/json" \
  -d @/tmp/ruleset.json "$API/rulesets" > /tmp/ruleset-resp.json
RULESET=$(python3 -c "import json; print(json.load(open('/tmp/ruleset-resp.json')).get('name', ''))" 2>/dev/null)
echo "Ruleset : $RULESET"
if [ -z "$RULESET" ]; then
  echo "ÉCHEC de création du ruleset, réponse de l'API :"
  head -c 800 /tmp/ruleset-resp.json; echo
  exit 1
fi

echo "== Création de la release cloud.firestore/$DB =="
python3 - "$RULESET" "$RELEASE" << 'PYEOF' > /tmp/release.json
import json, sys
print(json.dumps({"name": sys.argv[2], "rulesetName": sys.argv[1]}))
PYEOF
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "X-Goog-User-Project: $PROJECT" -H "Content-Type: application/json" \
  -d @/tmp/release.json "$API/releases" > /tmp/release-resp.json
head -c 400 /tmp/release-resp.json; echo

if grep -q "ALREADY_EXISTS" /tmp/release-resp.json; then
  echo "== La release existe déjà : mise à jour (UpdateReleaseRequest) =="
  python3 - "$RULESET" "$RELEASE" << 'PYEOF' > /tmp/update.json
import json, sys
print(json.dumps({
    "release": {"name": sys.argv[2], "rulesetName": sys.argv[1]},
    "updateMask": "rulesetName",
}))
PYEOF
  curl -s -X PATCH -H "Authorization: Bearer $TOKEN" -H "X-Goog-User-Project: $PROJECT" -H "Content-Type: application/json" \
    -d @/tmp/update.json "$API/releases/cloud.firestore/$DB" > /tmp/release-resp.json
  head -c 400 /tmp/release-resp.json; echo
fi

echo "== Vérification =="
curl -s -H "Authorization: Bearer $TOKEN" -H "X-Goog-User-Project: $PROJECT" "$API/releases/cloud.firestore/$DB" > /tmp/get-resp.json
python3 - "$RULESET" "$DB" << 'PYEOF'
import json, sys
attendu = sys.argv[1]
try:
    d = json.load(open('/tmp/get-resp.json'))
except Exception:
    d = {}
print(json.dumps(d, indent=2)[:600])
if d.get('rulesetName') == attendu:
    print(f"SUCCÈS : la base {sys.argv[2]} applique bien les règles du dépôt.")
else:
    print("ÉCHEC : la release ne pointe pas sur le ruleset créé — envoie une capture de cette sortie à Lia.")
PYEOF
