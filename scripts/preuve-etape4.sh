#!/usr/bin/env bash
# Preuve de l'étape 4 : un paiement rejoué avec la même clé n'est débité qu'une fois.
# Usage : API lancée (npm run dev), puis : bash scripts/preuve-etape4.sh [URL_API] [FICHIER_DB]
set -euo pipefail
API="${1:-http://localhost:3000/v1}"
DB="${2:-${DB_PATH:-miamzy.db}}"

sql() { node -e "const D=require('better-sqlite3');const db=new D(process.argv[1],{readonly:true});console.table(db.prepare(process.argv[2]).all())" "$DB" "$1"; }
first_pending() { node -e "const D=require('better-sqlite3');const db=new D(process.argv[1],{readonly:true});console.log(db.prepare(\"SELECT id FROM orders WHERE status='pending' ORDER BY id LIMIT 1 OFFSET ?\").get(Number(process.argv[2])).id)" "$DB" "$1"; }

TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
ORDER=$(first_pending 0)
OTHER=$(first_pending 1)
KEY=$(node -e "console.log(crypto.randomUUID())")
KEY2=$(node -e "console.log(crypto.randomUUID())")
pay() { curl -s -i -X POST "$API/orders/$1/payments" ${2:+-H "Idempotency-Key: $2"} | grep -v -i -E '^(date|connection|keep-alive|ratelimit-remaining):' | tr -d '\r'; }

echo "== Commande $ORDER (pending), clé $KEY"
echo; echo "== Paiements en base pour la commande $ORDER AVANT"
sql "SELECT * FROM payments WHERE order_id = $ORDER"

for i in 1 2 3; do
  echo; echo "== Envoi n°$i, même clé"
  pay "$ORDER" "$KEY" | tee "$TMP/r$i"; echo
done

echo; echo "== Les 3 réponses sont-elles identiques ? (en-têtes Date et RateLimit-Remaining exclus : ils changent à chaque requête)"
if cmp -s "$TMP/r1" "$TMP/r2" && cmp -s "$TMP/r1" "$TMP/r3"; then echo "OUI : identiques"; else echo "NON : différentes"; fi

echo; echo "== Paiements en base pour la commande $ORDER APRÈS 3 envois"
sql "SELECT * FROM payments WHERE order_id = $ORDER"

echo; echo "== Clé différente, autre commande ($OTHER) : nouveau paiement"
pay "$OTHER" "$KEY2"; echo

echo; echo "== Clé différente, même commande $ORDER (déjà payée) : 409, aucun débit"
pay "$ORDER" "$(node -e "console.log(crypto.randomUUID())")"; echo

echo; echo "== Sans clé : refusé avec un message clair"
pay "$ORDER" ""; echo

echo; echo "== Même clé réutilisée pour une autre commande : 422"
pay "$OTHER" "$KEY"; echo

echo; echo "== Table des paiements pour les deux commandes"
sql "SELECT * FROM payments WHERE order_id IN ($ORDER, $OTHER)"
echo; echo "== Table des clés d'idempotence"
sql "SELECT key, state, status_code, location, created_at FROM idempotency_keys"
