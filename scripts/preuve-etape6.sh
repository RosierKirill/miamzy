#!/usr/bin/env bash
# Preuve de l'étape 6 : au-delà de la limite, 429 + Retry-After, un 2e client n'est pas bloqué,
# et une requête refusée ne touche pas la base.
# Le script lance sa propre API (port 3106) avec DB_TRACE=1 pour compter les requêtes SQL exécutées.
# Usage : bash scripts/preuve-etape6.sh [FICHIER_DB]   (lecture seule : uniquement des GET)
set -euo pipefail
cd "$(dirname "$0")/.."
DB="${1:-${DB_PATH:-miamzy.db}}"
PORT=3106
TMP=$(mktemp -d)
LOG="$TMP/server.log"

DB_PATH="$DB" PORT=$PORT DB_TRACE=1 node --import tsx src/server.ts > "$LOG" 2>&1 &
SERVER=$!
trap 'kill $SERVER 2>/dev/null; rm -rf "$TMP"' EXIT
for _ in $(seq 50); do curl -s -o /dev/null "http://127.0.0.1:$PORT/v1/orders/1" --interface 127.0.0.9 && break; sleep 0.2; done
: > "$LOG"   # on ne garde que les logs de la démonstration

{ node --input-type=module - "$PORT" <<'EOF'
import http from "node:http";
const PORT = Number(process.argv[2]);

// Requête GET depuis une adresse source choisie : 127.0.0.1 et 127.0.0.2 = deux clients différents
const get = (path, from) => new Promise((resolve, reject) => {
  http.get({ host: "127.0.0.1", port: PORT, path, localAddress: from, agent: false }, (res) => {
    let body = "";
    res.on("data", (c) => (body += c));
    res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
  }).on("error", reject);
});

console.log("== Client A (127.0.0.1) : boucle de 200 requêtes GET /v1/orders/1, le plus vite possible");
const counts = {};
let first429;
const t0 = Date.now();
for (let i = 0; i < 200; i++) {
  const r = await get("/v1/orders/1", "127.0.0.1");
  counts[r.status] = (counts[r.status] ?? 0) + 1;
  if (r.status === 429 && !first429) first429 = { n: i + 1, ...r };
}
console.log(`Durée : ${Date.now() - t0} ms`);
console.table(Object.entries(counts).map(([statut, nombre]) => ({ statut, nombre })));
console.log(`OK_A=${counts[200] ?? 0}`);

console.log(`\n== Première réponse 429 (requête n°${first429.n})`);
console.log(`HTTP ${first429.status}`);
for (const h of ["retry-after", "ratelimit-limit", "ratelimit-remaining", "content-type"]) console.log(`${h}: ${first429.headers[h]}`);
console.log(JSON.stringify(JSON.parse(first429.body), null, 2));

console.log("\n== Pendant que A est bloqué, client B (127.0.0.2) : 5 requêtes");
const b = [];
for (let i = 0; i < 5; i++) b.push((await get("/v1/orders/1", "127.0.0.2")).status);
console.log(`Statuts de B : ${b.join(", ")}`);
console.log(`OK_B=${b.filter((s) => s === 200).length}`);

const a = await get("/v1/orders/1", "127.0.0.1");
console.log(`\nA juste après : ${a.status} (Retry-After: ${a.headers["retry-after"]} s)`);
const wait = Number(a.headers["retry-after"] ?? 1);
await new Promise((r) => setTimeout(r, wait * 1000));
const a2 = await get("/v1/orders/1", "127.0.0.1");
console.log(`A après avoir attendu ${wait} s : ${a2.status}`);
console.log(`OK_A_FIN=${(a.status === 200 ? 1 : 0) + (a2.status === 200 ? 1 : 0)}`);
EOF
} 2>&1 | tee "$TMP/out.txt"

# Chaque réponse 200 de GET /orders/{id} exécute exactement une fois « SELECT * FROM orders WHERE id = ? »
OK=$(grep -E '^OK_(A|B|A_FIN)=' "$TMP/out.txt" | cut -d= -f2 | awk '{s+=$1} END {print s}')
SQL=$(grep -c '^\[sql\] SELECT \* FROM orders WHERE id = ' "$LOG" || true)
echo
echo "== La base a-t-elle été touchée par les requêtes refusées ?"
echo "Réponses 200 au total (A + B) : $OK"
echo "Requêtes SQL « SELECT * FROM orders WHERE id = ? » exécutées : $SQL"
if [ "$OK" = "$SQL" ]; then echo "OUI, identiques : les 429 n'ont exécuté aucune requête SQL"; else echo "NON : écart entre réponses 200 et requêtes SQL"; fi
