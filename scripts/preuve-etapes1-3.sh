#!/usr/bin/env bash
# Preuves des étapes 1, 2 et 3.
# Le script lance sa propre API (port 3103) sur une base temporaire fraîchement remplie,
# avec DB_TRACE=1 pour montrer la requête SQL de la liste. miamzy.db n'est pas touchée.
# Usage : bash scripts/preuve-etapes1-3.sh [1|2|3]   (sans argument : les trois)
set -euo pipefail
cd "$(dirname "$0")/.."
ONLY="${1:-all}"
PORT=3103
API="http://127.0.0.1:$PORT/v1"
TMP=$(mktemp -d)
LOG="$TMP/server.log"

DB_PATH="$TMP/demo.db" npx tsx src/seed.ts > /dev/null
DB_PATH="$TMP/demo.db" PORT=$PORT DB_TRACE=1 node --import tsx src/server.ts > "$LOG" 2>&1 &
SERVER=$!
trap 'kill $SERVER 2>/dev/null; rm -rf "$TMP"' EXIT
for _ in $(seq 50); do curl -s -o /dev/null --interface 127.0.0.9 "$API/orders/1" && break; sleep 0.2; done

# Affiche la commande, puis le statut, les en-têtes utiles et le corps (JSON indenté)
show() {
  echo "\$ curl $*"
  curl -s -i "$@" | tr -d '\r' | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const [head, ...rest] = s.split("\n\n"); const body = rest.join("\n\n");
      for (const l of head.split("\n")) if (/^(HTTP|location|content-type|retry-after)/i.test(l)) console.log(l);
      try { console.log(JSON.stringify(JSON.parse(body), null, 2)); } catch { console.log(body); }
    });'
  echo
}
# Version courte pour les longues listes : seulement le résumé
summary() {
  echo "\$ curl $*"
  curl -s -i "$@" | tr -d '\r' | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const [head, ...rest] = s.split("\n\n"); const j = JSON.parse(rest.join("\n\n"));
      console.log(head.split("\n")[0]);
      console.log(`data : ${j.data.length} commandes (ids ${j.data[0].id} à ${j.data.at(-1).id}) | limit : ${j.limit} | nextCursor : ${j.nextCursor}`);
      console.log(`1re commande : ${JSON.stringify(j.data[0])}`);
      process.stdout.write(j.nextCursor ?? "");
    });' | tee "$TMP/last" | sed -n '1,3p'
  echo; echo
}

if [[ "$ONLY" == all || "$ONLY" == 1 ]]; then
  echo "################ ÉTAPE 1 — Les cinq routes qui marchent ################"
  echo
  node -e "const D=require('better-sqlite3');const db=new D(process.argv[1],{readonly:true});for(const t of ['users','restaurants','menu_items','orders'])console.log(t.padEnd(12),db.prepare('SELECT COUNT(*) n FROM '+t).get().n)" "$TMP/demo.db" | sed '1i == Contenu de la base (au moins 20 restaurants et 5 000 commandes)'
  echo
  echo "== 1. Lister les commandes"
  show "$API/orders?limit=3"
  echo "== 2. Consulter une commande"
  show "$API/orders/1"
  echo "== 3. Créer une commande (201 Created + Location, pas un simple 200)"
  show -X POST "$API/restaurants/3/orders" -H 'Content-Type: application/json' -d '{"userId":1,"items":[{"menuItemId":10,"quantity":2},{"menuItemId":11,"quantity":1}]}'
  echo "== 4. Payer une commande"
  show -X POST "$API/orders/5001/payments" -H "Idempotency-Key: $(node -e 'console.log(crypto.randomUUID())')"
  echo "== 5. Profil d'un utilisateur"
  show "$API/users/1"
fi

if [[ "$ONLY" == all || "$ONLY" == 2 ]]; then
  echo "################ ÉTAPE 2 — Des erreurs qui disent la vérité ################"
  echo
  echo "== Erreur 1 : une commande qui n'existe pas → 404"
  show "$API/orders/999999"
  echo "== Erreur 2 : un panier vide → 422, avec le champ à corriger"
  show -X POST "$API/restaurants/3/orders" -H 'Content-Type: application/json' -d '{"userId":1,"items":[]}'
  echo "== Erreur 3 : du JSON illisible → 400, jamais 500"
  show -X POST "$API/restaurants/3/orders" -H 'Content-Type: application/json' -d '{"userId": 1, "items": ['
  echo "== Bonus : identifiant mal formé → 400, route inconnue → 404"
  show "$API/orders/abc"
  show "$API/getOrders"
  echo "== Même forme ? Clés de premier niveau de chaque erreur :"
  for args in "$API/orders/999999" "-X POST $API/restaurants/3/orders -H Content-Type:application/json -d {\"userId\":1,\"items\":[]}" "-X POST $API/restaurants/3/orders -H Content-Type:application/json -d {" "$API/orders/abc" "$API/getOrders"; do
    # shellcheck disable=SC2086
    curl -s $args | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(String(j.status).padEnd(4), Object.keys(j).join(", "))})'
  done
  echo
fi

if [[ "$ONLY" == all || "$ONLY" == 3 ]]; then
  echo "################ ÉTAPE 3 — Une liste qui ne déborde jamais ################"
  echo
  echo "== Sans paramètre : une page de 20, pas 5 000 commandes"
  summary "$API/orders"
  CURSOR=$(tail -c +1 "$TMP/last" | sed -n '4p')
  echo "== Page suivante avec le curseur reçu"
  summary "$API/orders?cursor=$CURSOR"
  : > "$LOG"
  echo "== Demande de 100 000 éléments : plafonnée à 100"
  summary "$API/orders?limit=100000"
  echo "== Requête réellement envoyée à la base pour cette demande (journal DB_TRACE)"
  echo "    Dans le code : SELECT * FROM orders WHERE id > ? ORDER BY id LIMIT ?"
  echo "    Exécutée     : $(grep -a 'FROM orders WHERE id > ' "$LOG" | tr -d '\000' | sed 's/^\[sql\] //' | tail -1)"
  echo "    → la base lit 101 lignes (100 + 1 pour savoir s'il y a une suite), pas 5 000"
  echo
  echo "== Plan d'exécution SQLite : recherche sur la clé primaire, jamais un parcours complet"
  node -e "const D=require('better-sqlite3');const db=new D(process.argv[1],{readonly:true});for(const r of db.prepare('EXPLAIN QUERY PLAN SELECT * FROM orders WHERE id > ? ORDER BY id LIMIT ?').all(0,101))console.log('    '+r.detail)" "$TMP/demo.db"
  echo
  echo "== Paramètres invalides → 400"
  show "$API/orders?limit=-5"
  show "$API/orders?cursor=falsifie"
fi
