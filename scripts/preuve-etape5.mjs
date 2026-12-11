// Preuve de l'étape 5 : le profil ne fuit ni e-mail, ni téléphone, ni mot de passe haché,
// et aucune autre route ne renvoie un utilisateur complet.
// Usage : API lancée (npm run dev), puis : node scripts/preuve-etape5.mjs [URL_API] [FICHIER_DB]
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";

const API = process.argv[2] ?? "http://localhost:3000/v1";
const db = new Database(process.argv[3] ?? process.env.DB_PATH ?? "miamzy.db", { readonly: true });

// 1. Les champs en base
console.log("== Colonnes de la table users");
console.table(db.prepare("PRAGMA table_info(users)").all().map((c) => ({ colonne: c.name, type: c.type })));

const user = db.prepare(
  "SELECT u.* FROM users u WHERE EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id) ORDER BY u.id LIMIT 1",
).get();
console.log(`== Ligne brute de l'utilisateur ${user.id} en base`);
console.table([{ ...user, password_hash: user.password_hash.slice(0, 30) + "…" }]);

// 2. La réponse du profil, à côté
const call = async (method, path, body, headers = {}) => {
  const res = await fetch(API + path, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { label: `${method} ${path}`, status: res.status, text: await res.text() };
};

const profile = await call("GET", `/users/${user.id}`);
console.log(`== Réponse de ${profile.label} → ${profile.status}`);
console.log(JSON.stringify(JSON.parse(profile.text), null, 2));

// 3. Toutes les routes qui touchent un utilisateur : on cherche les valeurs et les noms sensibles
const order = db.prepare("SELECT id, restaurant_id FROM orders WHERE user_id = ? LIMIT 1").get(user.id);
const dish = db.prepare("SELECT id FROM menu_items WHERE restaurant_id = ? LIMIT 1").get(order.restaurant_id);
const created = await call("POST", `/restaurants/${order.restaurant_id}/orders`,
  { userId: user.id, items: [{ menuItemId: dish.id, quantity: 1 }] });
const createdId = JSON.parse(created.text).id;

const responses = [
  profile,
  await call("GET", "/orders?limit=100"),
  await call("GET", `/orders/${order.id}`),
  created,
  await call("POST", `/orders/${createdId}/payments`, undefined, { "Idempotency-Key": randomUUID() }),
  await call("GET", "/users/999999"),
  await call("POST", `/restaurants/${order.restaurant_id}/orders`, { userId: user.id, items: [] }),
];

const secrets = { email: user.email, phone: user.phone, password_hash: user.password_hash, last_name: user.last_name };
const forbiddenKeys = /"(email|phone|password\w*|passwordHash|hash|lastName|last_name)"\s*:/i;

console.log("\n== Recherche de fuite dans chaque réponse");
let leaks = 0;
const rows = responses.map((r) => {
  const found = Object.entries(secrets).filter(([, v]) => r.text.includes(v)).map(([k]) => k);
  if (forbiddenKeys.test(r.text)) found.push("nom de champ sensible");
  leaks += found.length;
  return { route: r.label, statut: r.status, fuite: found.length ? found.join(", ") : "aucune" };
});
console.table(rows);
console.log(leaks === 0 ? "RÉSULTAT : aucune fuite" : `RÉSULTAT : ${leaks} fuite(s) détectée(s)`);
process.exitCode = leaks === 0 ? 0 : 1;
