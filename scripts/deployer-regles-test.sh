#!/usr/bin/env bash
# Déploie les règles Firestore du dépôt (branche main, firestore.rules)
# sur la base de test courses-buenos-test.
# À exécuter dans Cloud Shell (compte propriétaire du projet).
# Nécessaire car les règles sont propres à chaque base : la base de test
# créée vide refuse les lectures du navigateur (permission-denied),
# ce que l'application affiche comme « accès révoqué ».

PROJECT=reflected-processor-r3zd3
DB=courses-buenos-test
API=https://firebaserules.googleapis.com/v1/projects/$PROJECT

gcloud services enable firebaserules.googleapis.com --project="$PROJECT"
TOKEN=$(gcloud auth print-access-token)

echo "== Téléchargement des règles (branche main du dépôt) =="
curl -sL -o /tmp/firestore.rules https://raw.githubusercontent.com/Ludovic-prog/courses-buenos/main/firestore.rules
wc -l /tmp/firestore.rules

echo "== Création du ruleset =="
python3 - << 'PYEOF' > /tmp/ruleset.json
import json
content = open('/tmp/firestore.rules', encoding='utf-8').read()
print(json.dumps({"source": {"files": [{"name": "firestore.rules", "content": content}]}}))
PYEOF
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d @/tmp/ruleset.json "$API/rulesets" > /tmp/ruleset-resp.json
RULESET=$(python3 -c "import json; print(json.load(open('/tmp/ruleset-resp.json')).get('name', ''))")
echo "Ruleset : $RULESET"
if [ -z "$RULESET" ]; then
  echo "ÉCHEC de création du ruleset, réponse de l'API :"
  head -c 800 /tmp/ruleset-resp.json; echo
  exit 1
fi

RELEASE="projects/$PROJECT/releases/cloud.firestore/$DB"
python3 - "$RULESET" "$RELEASE" << 'PYEOF' > /tmp/release.json
import json, sys
print(json.dumps({"name": sys.argv[2], "rulesetName": sys.argv[1]}))
PYEOF

echo "== Attachement du ruleset à la base $DB =="
curl -s -X PATCH -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d @/tmp/release.json "$API/releases/cloud.firestore/$DB?updateMask=rulesetName" > /tmp/release-resp.json
head -c 500 /tmp/release-resp.json; echo
if grep -q "rulesetName" /tmp/release-resp.json; then
  echo "Release mise à jour."
else
  echo "PATCH sans effet — tentative de création de la release :"
  curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
    -d @/tmp/release.json "$API/releases" | head -c 500; echo
fi

echo "== Vérification (la release doit pointer sur le ruleset ci-dessus) =="
curl -s -H "Authorization: Bearer $TOKEN" "$API/releases/cloud.firestore/$DB" | head -c 600
echo ""
echo "Attendu : rulesetName = $RULESET"
