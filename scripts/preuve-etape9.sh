#!/usr/bin/env bash
# Preuve de l'étape 9 (bonus) : deux livreurs simulés.
#  - Livreur 1 (téléphone qui bugue, 127.0.0.1) : 50 positions par seconde pendant 5 s.
#  - Livreur 2 (normal, 127.0.0.2) : une position toutes les 2,5 s pendant ce temps.
#  - Un client (127.0.0.3) lit les positions.
# Le script lance sa propre API (port 3109) sur une base temporaire : miamzy.db n'est pas touchée.
# Usage : bash scripts/preuve-etape9.sh
set -euo pipefail
cd "$(dirname "$0")/.."
PORT=3109
TMP=$(mktemp -d)
LOG="$TMP/server.log"

DB_PATH="$TMP/demo.db" npx tsx src/seed.ts > /dev/null
DB_PATH="$TMP/demo.db" PORT=$PORT DB_TRACE=1 node --import tsx src/server.ts > "$LOG" 2>&1 &
SERVER=$!
trap 'kill $SERVER 2>/dev/null; rm -rf "$TMP"' EXIT
for _ in $(seq 50); do curl -s -o /dev/null --interface 127.0.0.9 "http://127.0.0.1:$PORT/v1/orders/1" && break; sleep 0.2; done
: > "$LOG"

{ node --input-type=module - "$PORT" <<'EOF'
import http from "node:http";
const PORT = Number(process.argv[2]);

const call = (method, path, from, body) => new Promise((resolve, reject) => {
  const payload = body ? JSON.stringify(body) : undefined;
  const t0 = performance.now();
  const req = http.request({ host: "127.0.0.1", port: PORT, path: `/v1${path}`, method, localAddress: from, agent: false,
    headers: payload ? { "Content-Type": "application/json" } : {} }, (res) => {
    let text = "";
    res.on("data", (c) => (text += c));
    res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, json: JSON.parse(text), ms: performance.now() - t0 }));
  });
  req.on("error", reject);
  if (payload) req.write(payload);
  req.end();
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Lyon, Place Bellecour, puis on avance un peu à chaque envoi
const pos = (i) => ({ lat: 45.757814 + i * 0.0001, lng: 4.832011 + i * 0.0001 });

console.log("== Avant : un client lit la position du livreur 2 (aucune position encore)");
const before = await call("GET", "/couriers/2/location", "127.0.0.3");
console.log(`GET /couriers/2/location → ${before.status} ${before.json.title}`);

// Livreur 1 : 50 positions/s pendant 5 s (250 envois), sans attendre les réponses (comme une boucle buguée)
const buggy = (async () => {
  const pending = [];
  for (let i = 0; i < 250; i++) {
    pending.push(call("PUT", "/couriers/1/location", "127.0.0.1", pos(i)));
    await sleep(20);
  }
  return Promise.all(pending);
})();

// Livreur 2 : rythme normal accéléré (1 envoi toutes les 2,5 s), en même temps
const normal = [];
for (let i = 0; i < 3; i++) {
  normal.push(await call("PUT", "/couriers/2/location", "127.0.0.2", pos(i)));
  if (i < 2) await sleep(2500);
}
const spam = await buggy;

console.log("\n== Livreur 1 (téléphone qui bugue) : 250 positions en 5 s");
const byStatus = {};
for (const r of spam) {
  const k = r.status === 429 ? `429 (${/positions/.test(r.json.detail) ? "limite du livreur" : "limite de l'adresse IP"})` : String(r.status);
  byStatus[k] = (byStatus[k] ?? 0) + 1;
}
console.table(Object.entries(byStatus).map(([statut, nombre]) => ({ statut, nombre })));
const first429 = spam.find((r) => r.status === 429);
console.log(`Exemple de 429 : Retry-After: ${first429.headers["retry-after"]} s`);
console.log(JSON.stringify(first429.json));
console.log(`OK_1=${spam.filter((r) => r.status < 300).length}`);

console.log("\n== Livreur 2 (normal), pendant ce temps");
console.table(normal.map((r, i) => ({ envoi: i + 1, statut: r.status, "durée (ms)": r.ms.toFixed(1) })));
console.log(`OK_2=${normal.filter((r) => r.status < 300).length}`);

console.log("\n== Un client lit les deux positions");
for (const id of [1, 2]) {
  const r = await call("GET", `/couriers/${id}/location`, "127.0.0.3");
  console.log(`GET /couriers/${id}/location → ${r.status} ${JSON.stringify(r.json)}`);
}

console.log("\n== Erreurs");
const bad = await call("PUT", "/couriers/3/location", "127.0.0.3", { lat: 123, lng: "est" });
console.log(`Coordonnées invalides → ${bad.status} ${JSON.stringify(bad.json.errors)}`);
const unknown = await call("PUT", "/couriers/999/location", "127.0.0.3", pos(0));
console.log(`Livreur inconnu → ${unknown.status} ${unknown.json.detail}`);
EOF
} 2>&1 | tee "$TMP/out.txt"

OK=$(grep -E '^OK_[12]=' "$TMP/out.txt" | cut -d= -f2 | awk '{s+=$1} END {print s}')
WRITES=$(grep -c 'INSERT INTO courier_locations' "$LOG" || true)
ROWS=$(DB_PATH="$TMP/demo.db" node -e "const D=require('better-sqlite3');console.log(new D(process.env.DB_PATH,{readonly:true}).prepare('SELECT COUNT(*) n FROM courier_locations').get().n)")
echo
echo "== Base de données"
echo "Positions acceptées (200/201) pour les deux livreurs : $OK"
echo "Écritures SQL dans courier_locations : $WRITES  → les 429 n'ont rien écrit"
echo "Lignes dans courier_locations : $ROWS (une par livreur : seule la dernière position est gardée)"
