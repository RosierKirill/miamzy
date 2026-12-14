import { createHash } from "node:crypto";
import { config } from "./config.js";
import { db, createSchema } from "./db.js";
import { hashPassword } from "./auth/password.js";

// Générateur pseudo-aléatoire à graine fixe : mêmes données à chaque lancement
let seed = 42;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
const pick = <T>(arr: T[]): T => arr[Math.floor(rand() * arr.length)];
const between = (min: number, max: number) => min + Math.floor(rand() * (max - min + 1));

const FIRST = ["Léa", "Samir", "Inès", "Tom", "Sarah", "Karim", "Chloé", "Hugo", "Yasmine", "Lucas", "Manon", "Noah"];
const LAST = ["Martin", "Bernard", "Haddad", "Petit", "Durand", "Moreau", "Nguyen", "Lefebvre", "Diallo", "Roux"];
const CITIES = ["Lyon", "Paris", "Nantes", "Lille", "Marseille"];
const KINDS = ["Pizzeria", "Sushi", "Burger", "Kebab", "Thaï", "Crêperie", "Bouchon", "Poke", "Libanais", "Indien"];
const DISHES = ["Menu du jour", "Plat signature", "Entrée", "Dessert", "Boisson", "Formule midi", "Assiette veggie"];

const NB_USERS = 300;
const NB_RESTAURANTS = 20;
const NB_ORDERS = 5000;

createSchema();
db.exec("DELETE FROM oauth_codes; DELETE FROM grants; DELETE FROM oauth_clients; DELETE FROM courier_locations; DELETE FROM idempotency_keys; DELETE FROM payments; DELETE FROM order_items; DELETE FROM orders; DELETE FROM menu_items; DELETE FROM restaurants; DELETE FROM users; DELETE FROM couriers;");

// Bloc 2, étape 9 : aucun mot de passe dans le code. Ils viennent de .env (voir .env.example).
// Les comptes de démo partagent un même hash (un seul calcul : Argon2id est lent exprès).
// Les comptes créés par l'API (inscription) ont chacun leur propre sel.
const sharedHash = await hashPassword(config.demoPassword());
const adminHash = await hashPassword(config.adminPassword());

db.transaction(() => {
  const insUser = db.prepare("INSERT INTO users (id, first_name, last_name, email, phone, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
  for (let i = 1; i <= NB_USERS; i++) {
    const f = pick(FIRST), l = pick(LAST);
    insUser.run(i, f, l, `${f}.${l}.${i}@exemple.fr`.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, ""),
      `06 ${between(10, 99)} ${between(10, 99)} ${between(10, 99)} ${between(10, 99)}`, sharedHash,
      new Date(Date.UTC(2025, between(0, 11), between(1, 28))).toISOString());
  }

  const insResto = db.prepare("INSERT INTO restaurants (id, name, city) VALUES (?, ?, ?)");
  const insDish = db.prepare("INSERT INTO menu_items (restaurant_id, name, price_cents) VALUES (?, ?, ?)");
  const menus: Record<number, { id: number; price: number }[]> = {};
  for (let r = 1; r <= NB_RESTAURANTS; r++) {
    insResto.run(r, `${KINDS[(r - 1) % KINDS.length]} ${r}`, pick(CITIES));
    menus[r] = [];
    for (const d of DISHES.slice(0, between(4, DISHES.length))) {
      const price = between(3, 25) * 100 + pick([0, 50, 90]);
      const { lastInsertRowid } = insDish.run(r, d, price);
      menus[r].push({ id: Number(lastInsertRowid), price });
    }
  }

  const insOrder = db.prepare("INSERT INTO orders (id, user_id, restaurant_id, status, total_cents, created_at) VALUES (?, ?, ?, ?, ?, ?)");
  const insItem = db.prepare("INSERT INTO order_items (order_id, menu_item_id, quantity, unit_price_cents) VALUES (?, ?, ?, ?)");
  const insPay = db.prepare("INSERT INTO payments (order_id, amount_cents, status, created_at) VALUES (?, ?, 'succeeded', ?)");
  for (let o = 1; o <= NB_ORDERS; o++) {
    const r = between(1, NB_RESTAURANTS);
    const dishes = [...menus[r]].sort(() => rand() - 0.5).slice(0, between(1, 3));
    const qty = dishes.map(() => between(1, 3));
    const total = dishes.reduce((s, d, i) => s + d.price * qty[i], 0);
    const paid = rand() < 0.85;
    const date = new Date(Date.UTC(2026, between(0, 10), between(1, 28), between(11, 22), between(0, 59))).toISOString();
    insOrder.run(o, between(1, NB_USERS), r, paid ? "paid" : "pending", total, date);
    dishes.forEach((d, i) => insItem.run(o, d.id, qty[i], d.price));
    if (paid) insPay.run(o, total, date);
  }
})();

// Étape 9 : 30 livreurs. Généré APRÈS le reste : les données des étapes 1 à 8 restent identiques
const NB_COURIERS = 30;
db.transaction(() => {
  const insCourier = db.prepare("INSERT INTO couriers (id, first_name, phone) VALUES (?, ?, ?)");
  for (let c = 1; c <= NB_COURIERS; c++) {
    insCourier.run(c, pick(FIRST), `07 ${between(10, 99)} ${between(10, 99)} ${between(10, 99)} ${between(10, 99)}`);
  }
})();

// Bloc 2 : les commandes payées sont confiées à un livreur (répartition fixe, reproductible)
db.prepare("UPDATE orders SET courier_id = ((id - 1) % 30) + 1 WHERE status = 'paid'").run();

// Bloc 2, étape 1 : un administrateur et un compte par livreur. Créés ICI, jamais par l'API :
// aucune route ne permet de créer un admin ni de changer un rôle.
db.transaction(() => {
  const insAccount = db.prepare(
    "INSERT INTO users (id, first_name, last_name, email, phone, password_hash, created_at, role, courier_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const createdAt = "2025-01-01T00:00:00.000Z";
  insAccount.run(NB_USERS + 1, "Admin", "Miamzy", "admin@miamzy.fr", "01 00 00 00 00",
    adminHash, createdAt, "admin", null);
  const couriers = db.prepare("SELECT id, first_name, phone FROM couriers ORDER BY id").all() as { id: number; first_name: string; phone: string }[];
  for (const c of couriers) {
    insAccount.run(NB_USERS + 1 + c.id, c.first_name, "Livreur", `livreur${c.id}@miamzy.fr`, c.phone, sharedHash, createdAt, "courier", c.id);
  }
})();

// Bonus (étape 12) : l'appli partenaire StatResto, enregistrée avec son adresse de retour exacte
db.prepare("INSERT INTO oauth_clients (client_id, name, redirect_uri, secret_hash) VALUES (?, ?, ?, ?)").run(
  "statresto", "StatResto", "http://localhost:4000/callback",
  createHash("sha256").update(config.oauthClientSecret()).digest("hex"));

const count = (t: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
console.log(`Base remplie : ${count("users")} utilisateurs, ${count("restaurants")} restaurants, ${count("menu_items")} plats, ${count("orders")} commandes, ${count("couriers")} livreurs.`);
const demo = db.prepare("SELECT email FROM users WHERE id IN (4, 5) ORDER BY id").all() as { email: string }[];
console.log(`Comptes de démo (mots de passe dans .env) : clients ${demo.map((u) => u.email).join(", ")} ; livreur livreur1@miamzy.fr ; admin admin@miamzy.fr.`);
