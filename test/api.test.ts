import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startApi, expectProblem } from "./helpers.js";

/**
 * Les protections de l'API. Chaque test vérifie une VALEUR MÉTIER, pas seulement un code
 * de statut (cas 9 : un test qui ne regarde que le 200 reste vert avec une remise appliquée deux fois).
 * Chaque test a été vérifié par sabotage : retirer la protection le fait passer au rouge (voir DECISIONS.md).
 * Bloc 2 : mêmes vérifications, chaque appel présente désormais le jeton de l'utilisateur concerné.
 */

let api: Awaited<ReturnType<typeof startApi>>;
let client1: string, admin: string;
before(async () => {
  api = await startApi();
  client1 = await api.tokenFor(1);
  admin = await api.tokenFor(301);
});
after(async () => { await api.close(); });

const pendingOrder = (offset = 0) =>
  (api.db.prepare("SELECT id, user_id, total_cents FROM orders WHERE status = 'pending' ORDER BY id LIMIT 1 OFFSET ?")
    .get(offset) as { id: number; user_id: number; total_cents: number });

const paymentsOf = (orderId: number) =>
  (api.db.prepare("SELECT COUNT(*) AS n FROM payments WHERE order_id = ?").get(orderId) as { n: number }).n;
const statusOf = (orderId: number) =>
  (api.db.prepare("SELECT status FROM orders WHERE id = ?").get(orderId) as { status: string }).status;

// Un panier valide du restaurant 3
const cart = () => {
  const dishes = api.db.prepare("SELECT id, price_cents FROM menu_items WHERE restaurant_id = 3 ORDER BY id LIMIT 2")
    .all() as { id: number; price_cents: number }[];
  return {
    items: [{ menuItemId: dishes[0].id, quantity: 2 }, { menuItemId: dishes[1].id, quantity: 1 }],
    subtotal: dishes[0].price_cents * 2 + dishes[1].price_cents,
  };
};

/* 1. Le double paiement (étape 4) */
test("un paiement envoyé 3 fois avec la même clé ne débite qu'une fois, et les 3 réponses sont identiques", async () => {
  const order = pendingOrder();
  const key = randomUUID();
  const token = await api.tokenFor(order.user_id);
  const pay = () => api.request("POST", `/orders/${order.id}/payments`, { token, headers: { "Idempotency-Key": key } });

  const responses = [await pay(), await pay(), await pay()];

  for (const r of responses) {
    assert.equal(r.status, 201);
    assert.equal(r.text, responses[0].text, "les 3 corps doivent être identiques");
    assert.equal(r.headers.location, responses[0].headers.location);
  }
  assert.equal(responses[0].json.amountCents, order.total_cents, "le montant débité est le total de la commande");

  assert.equal(paymentsOf(order.id), 1, "un seul paiement en base");

  // Une autre clé sur la même commande, déjà payée : refus, toujours un seul paiement
  const again = await api.request("POST", `/orders/${order.id}/payments`, { token, headers: { "Idempotency-Key": randomUUID() } });
  expectProblem(assert, again, 409, "order-already-paid");
  assert.equal(paymentsOf(order.id), 1);
});

test("un paiement sans clé d'idempotence est refusé, et rien n'est débité", async () => {
  const order = pendingOrder(1);
  const res = await api.request("POST", `/orders/${order.id}/payments`, { token: await api.tokenFor(order.user_id) });
  expectProblem(assert, res, 400, "idempotency-key-missing");
  assert.match(res.json.detail, /Idempotency-Key/);
  assert.equal(paymentsOf(order.id), 0);
  assert.equal(statusOf(order.id), "pending");
});

/* 2. La liste plafonnée (étape 3) */
test("la liste plafonne à 100 éléments, lit seulement la page en base, et la page suivante ne répète rien", async () => {
  api.sqlLog.length = 0;
  const big = await api.request("GET", "/orders?limit=100000", { token: admin });
  assert.equal(big.status, 200);
  assert.equal(big.json.data.length, 100, "jamais plus que le maximum");
  assert.equal(big.json.limit, 100, "la taille appliquée est annoncée");

  const listSql = api.sqlLog.find((s) => /FROM orders/i.test(s));
  assert.match(listSql!, /LIMIT \?/i, "la base ne doit lire que la page demandée");

  const def = await api.request("GET", "/orders", { token: admin });
  assert.equal(def.json.data.length, 20, "20 par défaut, pas 5 000");

  const next = await api.request("GET", `/orders?limit=20&cursor=${def.json.nextCursor}`, { token: admin });
  assert.equal(next.json.data.length, 20);
  assert.ok(next.json.data[0].id > def.json.data.at(-1).id, "la page 2 commence après la page 1");
  const ids = new Set([...def.json.data, ...next.json.data].map((o: any) => o.id));
  assert.equal(ids.size, 40, "aucune commande en double entre deux pages");
});

/* 3. Le profil sans fuite (étape 5) */
test("le profil et les commandes ne renvoient jamais l'e-mail, le téléphone ni le mot de passe haché", async () => {
  const user = api.db.prepare("SELECT * FROM users WHERE id = 1").get() as Record<string, string>;
  const profile = await api.request("GET", "/users/1", { token: client1 });
  assert.equal(profile.status, 200);
  assert.deepEqual(Object.keys(profile.json).sort(), ["firstName", "id", "memberSince"], "liste fermée de champs");

  // On cherche les VALEURS, pas seulement les noms : un champ renommé (ex. « contact ») serait aussi attrapé
  const order = api.db.prepare("SELECT id FROM orders WHERE user_id = 1 LIMIT 1").get() as { id: number };
  const created = await api.request("POST", "/restaurants/3/orders", { token: client1, body: { userId: 1, items: cart().items } });
  for (const r of [profile, await api.request("GET", `/orders/${order.id}`, { token: client1 }), created, await api.request("GET", "/orders?limit=100", { token: client1 })]) {
    for (const secret of [user.email, user.phone, user.password_hash, user.last_name]) {
      assert.ok(!r.text.includes(secret), `fuite de « ${secret.slice(0, 20)} » dans une réponse`);
    }
  }
});

/* 4. Le 404 */
test("une commande ou un utilisateur inexistant renvoie 404 au format Problem Details", async () => {
  const order = await api.request("GET", "/orders/999999", { token: admin });
  expectProblem(assert, order, 404, "not-found");
  assert.match(order.json.detail, /999999/, "le message dit quelle ressource manque");
  assert.equal(order.json.instance, "/v1/orders/999999");

  expectProblem(assert, await api.request("GET", "/users/999999", { token: admin }), 404, "not-found");
  expectProblem(assert, await api.request("GET", "/getOrders", { token: admin }), 404, "route-not-found");
});

/* 5. Des erreurs qui disent la vérité (étape 2) */
test("JSON illisible : 400 et jamais 500 ; panier vide : 422 qui désigne le champ à corriger", async () => {
  const broken = await api.request("POST", "/restaurants/3/orders", { token: client1, rawBody: '{"userId": 1, "items": [' });
  expectProblem(assert, broken, 400, "bad-request");

  const empty = await api.request("POST", "/restaurants/3/orders", { token: client1, body: { userId: 1, items: [] } });
  expectProblem(assert, empty, 422, "validation-error");
  assert.deepEqual(empty.json.errors.map((e: any) => e.field), ["items"]);
  assert.match(empty.json.errors[0].message, /vide/);
});

/* 6. Création : 201, Location, prix calculé par le serveur (étape 1) */
test("créer une commande renvoie 201 + Location, et le total vient du menu, pas du client", async () => {
  const { items, subtotal } = cart();
  const res = await api.request("POST", "/restaurants/3/orders", { token: client1, body: { userId: 1, items, totalCents: 1 } });
  assert.equal(res.status, 201);
  assert.equal(res.headers.location, `/v1/orders/${res.json.id}`);
  assert.equal(res.json.totalCents, subtotal, "le totalCents envoyé par le client est ignoré");
  assert.equal(res.json.status, "pending");

  const fetched = await api.request("GET", res.headers.location!.replace("/v1", ""), { token: client1 });
  assert.equal(fetched.json.totalCents, subtotal);
});

/* 7. Le code promo (étape 7) */
test("un code promo réduit le prix une seule fois, jusqu'au paiement ; sans code rien ne change", async () => {
  const { items, subtotal } = cart();
  const discount = Math.floor((subtotal * 10) / 100);

  const without = await api.request("POST", "/restaurants/3/orders", { token: client1, body: { userId: 1, items } });
  assert.equal(without.json.totalCents, subtotal);
  assert.equal(without.json.discountCents, 0);
  assert.equal(without.json.promoCode, null);

  const withCode = await api.request("POST", "/restaurants/3/orders", { token: client1, body: { userId: 1, items, promoCode: "bienvenue10" } });
  assert.equal(withCode.status, 201);
  assert.equal(withCode.json.subtotalCents, subtotal);
  assert.equal(withCode.json.discountCents, discount);
  assert.equal(withCode.json.totalCents, subtotal - discount);
  assert.equal(withCode.json.promoCode, "BIENVENUE10");

  // Le bug du cas 9 : la remise ne doit pas être appliquée une 2e fois au paiement
  const pay = await api.request("POST", `/orders/${withCode.json.id}/payments`, { token: client1, headers: { "Idempotency-Key": randomUUID() } });
  assert.equal(pay.json.amountCents, subtotal - discount);

  const expired = await api.request("POST", "/restaurants/3/orders", { token: client1, body: { userId: 1, items, promoCode: "NOEL2025" } });
  expectProblem(assert, expired, 422, "validation-error");
  assert.equal(expired.json.errors[0].field, "promoCode");
});
