import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { SignJWT } from "jose";
import { startApi, expectProblem, TEST_SECRETS } from "./helpers.js";

/**
 * Bloc 2, étape 11 : chaque attaque du cours devient un test qui tourne tout seul.
 * Un test de sécurité vérifie un REFUS : le bon code d'erreur, ET rien de modifié en base.
 */

let api: Awaited<ReturnType<typeof startApi>>;
// Clients 4 et 5 du seed (ils ont tous deux des commandes en attente), admin 301, livreur n° 1 = compte 302
let clientA: string, clientB: string, admin: string, courier1: string;
before(async () => {
  api = await startApi();
  [clientA, clientB, admin, courier1] = await Promise.all([4, 5, 301, 302].map((id) => api.tokenFor(id)));
});
after(async () => { await api.close(); });

const count = (sql: string, ...params: unknown[]) => (api.db.prepare(sql).get(...params) as { n: number }).n;
const orderOf = (userId: number, status = "pending") =>
  api.db.prepare("SELECT id, total_cents FROM orders WHERE user_id = ? AND status = ? ORDER BY id LIMIT 1").get(userId, status) as { id: number; total_cents: number };
const dish = (restaurantId: number) =>
  api.db.prepare("SELECT id, price_cents FROM menu_items WHERE restaurant_id = ? ORDER BY id LIMIT 1").get(restaurantId) as { id: number; price_cents: number };

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const decode = (t: string) => JSON.parse(Buffer.from(t.split(".")[1], "base64url").toString());
const secret = () => new TextEncoder().encode(TEST_SECRETS.JWT_SECRET);

async function register(overrides: Record<string, unknown> = {}) {
  const email = `test-${randomUUID()}@exemple.fr`;
  const password = `pw-${randomBytes(9).toString("hex")}`;
  const res = await api.request("POST", "/auth/register", {
    body: { email, password, firstName: "Zoé", lastName: "Testeur", phone: "06 11 22 33 44", ...overrides },
  });
  return { res, email, password };
}

/* ---------- Étape 1 : comptes et rôles ---------- */
test("[étape 1] l'inscription crée toujours un client, même si on envoie role: admin ; le mot de passe n'est lisible nulle part", async () => {
  const { res, email, password } = await register({ role: "admin", isAdmin: true, id: 1 });
  assert.equal(res.status, 201);
  assert.equal(res.json.role, "client", "le rôle envoyé est ignoré");
  assert.notEqual(res.json.id, 1, "l'id envoyé est ignoré");

  const row = api.db.prepare("SELECT role, password_hash FROM users WHERE email = ?").get(email) as { role: string; password_hash: string };
  assert.equal(row.role, "client");
  assert.match(row.password_hash, /^\$argon2id\$v=19\$m=65536,t=3,p=4\$/, "haché avec Argon2id, sel et paramètres stockés");
  assert.ok(!row.password_hash.includes(password), "pas de mot de passe en clair en base");

  const token = (await api.login(email, password)).json.accessToken;
  const me = await api.request("GET", "/me", { token });
  for (const r of [res, me]) {
    assert.ok(!r.text.includes(password), "le mot de passe ne sort dans aucune réponse");
    assert.ok(!r.text.includes("$argon2"), "le hash non plus");
    assert.ok(!("password" in r.json) && !("passwordHash" in r.json));
  }
  // Le jeu de données contient au moins 2 clients, 1 livreur, 1 admin
  assert.ok(count("SELECT COUNT(*) AS n FROM users WHERE role = 'client'") >= 2);
  assert.ok(count("SELECT COUNT(*) AS n FROM users WHERE role = 'courier'") >= 1);
  assert.equal(count("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'"), 1);
});

/* ---------- Étape 2 : connexion et jeton ---------- */
test("[étape 2] connexion : 200 + jeton de 15 min au plus ; mauvais identifiants : 401 avec le même message, compte existant ou non", async () => {
  const { email, password } = await register();
  const ok = await api.login(email, password);
  assert.equal(ok.status, 200);
  const claims = decode(ok.json.accessToken);
  assert.ok(claims.exp - claims.iat <= 900, "durée de vie ≤ 15 min");
  assert.deepEqual(Object.keys(claims).sort(), ["aud", "exp", "iat", "iss", "jti", "role", "sub", "typ"], "rien de personnel dans le jeton");

  const wrongPassword = await api.login(email, "pas-le-bon-mot-de-passe");
  const unknownAccount = await api.login(`inconnu-${randomUUID()}@exemple.fr`, "pas-le-bon-mot-de-passe");
  expectProblem(assert, wrongPassword, 401, "invalid-credentials");
  expectProblem(assert, unknownAccount, 401, "invalid-credentials");
  assert.equal(wrongPassword.json.detail, unknownAccount.json.detail, "l'attaquant ne peut pas savoir si le compte existe (cas 2)");
});

test("[étape 2] sans jeton, toutes les routes du TP 1 répondent 401", async () => {
  const calls: [string, string][] = [
    ["GET", "/orders"], ["GET", "/orders/1"], ["POST", "/restaurants/3/orders"], ["POST", "/orders/1/payments"],
    ["GET", "/users/1"], ["PUT", "/couriers/1/location"], ["GET", "/couriers/1/location"], ["GET", "/admin/orders"],
  ];
  const before = count("SELECT COUNT(*) AS n FROM orders");
  for (const [method, path] of calls) {
    const res = await api.request(method, path, { body: method === "GET" ? undefined : {} });
    expectProblem(assert, res, 401, "unauthenticated");
    assert.match(String(res.headers["www-authenticate"]), /^Bearer/);
  }
  assert.equal(count("SELECT COUNT(*) AS n FROM orders"), before, "aucune commande créée");
});

test("[étape 2] un jeton expiré : 401", async () => {
  const expired = await new SignJWT({ typ: "user", role: "client" }).setProtectedHeader({ alg: "HS256" })
    .setSubject("1").setIssuer("miamzy-api").setAudience("miamzy")
    .setIssuedAt(Math.floor(Date.now() / 1000) - 1000).setExpirationTime(Math.floor(Date.now() / 1000) - 100)
    .sign(secret());
  expectProblem(assert, await api.request("GET", "/orders", { token: expired }), 401, "token-expired");
});

/* ---------- Étape 3 : jeton infalsifiable (cas 3) ---------- */
test("[étape 3] jeton au rôle modifié à la main, jeton sans signature, jeton signé avec une autre clé : 401", async () => {
  const [header, , signature] = clientA.split(".");
  const asAdmin = { ...decode(clientA), role: "admin" };

  const tampered = `${header}.${b64(asAdmin)}.${signature}`;
  const unsigned = `${b64({ alg: "none", typ: "JWT" })}.${b64(asAdmin)}.`;
  const otherKey = await new SignJWT({ typ: "user", role: "admin" }).setProtectedHeader({ alg: "HS256" })
    .setSubject("1").setIssuer("miamzy-api").setAudience("miamzy").setIssuedAt().setExpirationTime("5m")
    .sign(randomBytes(48));

  for (const token of [tampered, unsigned, otherKey]) {
    const res = await api.request("GET", "/admin/orders", { token });
    expectProblem(assert, res, 401, "invalid-token");
    assert.ok(!("data" in res.json), "aucune donnée");
  }
});

/* ---------- Étape 4 : chacun ses commandes (cas 1) ---------- */
test("[étape 4] un client ne voit, ne lit et ne paie que ses commandes : celles d'un autre répondent comme si elles n'existaient pas", async () => {
  const mine = await api.request("GET", "/orders?limit=100", { token: clientB });
  assert.equal(mine.status, 200);
  assert.ok(mine.json.data.length > 0);
  assert.ok(mine.json.data.every((o: any) => o.userId === 5), "la liste ne contient que les commandes du client connecté");

  const other = orderOf(4);
  const readOther = await api.request("GET", `/orders/${other.id}`, { token: clientB });
  const readMissing = await api.request("GET", "/orders/999999", { token: clientB });
  expectProblem(assert, readOther, 404, "not-found");
  assert.equal(readOther.json.title, readMissing.json.title, "même réponse que pour une commande inexistante");

  expectProblem(assert, await api.request("GET", "/users/4", { token: clientB }), 404, "not-found");

  const pay = await api.request("POST", `/orders/${other.id}/payments`, { token: clientB, headers: { "Idempotency-Key": randomUUID() } });
  expectProblem(assert, pay, 404, "not-found");
  assert.equal(count("SELECT COUNT(*) AS n FROM payments WHERE order_id = ?", other.id), 0, "rien n'est débité");
  assert.equal((api.db.prepare("SELECT status FROM orders WHERE id = ?").get(other.id) as { status: string }).status, "pending");

  // L'identité vient du jeton : un userId glissé dans le corps est ignoré
  const d = dish(3);
  const created = await api.request("POST", "/restaurants/3/orders", { token: clientB, body: { userId: 4, items: [{ menuItemId: d.id, quantity: 1 }] } });
  assert.equal(created.status, 201);
  assert.equal(created.json.userId, 5, "la commande est créée pour le client du jeton, pas pour l'userId envoyé");
});

test("[étape 4] une clé d'idempotence volée ne rejoue pas le reçu d'un autre client", async () => {
  const order = orderOf(4);
  const key = randomUUID();
  const paid = await api.request("POST", `/orders/${order.id}/payments`, { token: clientA, headers: { "Idempotency-Key": key } });
  assert.equal(paid.status, 201);
  const replay = await api.request("POST", `/orders/${order.id}/payments`, { token: clientB, headers: { "Idempotency-Key": key } });
  expectProblem(assert, replay, 404, "not-found");
  assert.ok(!replay.text.includes(paid.headers.location!), "le reçu du client A n'est pas renvoyé au client B");
  assert.equal(count("SELECT COUNT(*) AS n FROM payments WHERE order_id = ?", order.id), 1);
});

/* ---------- Étape 5 : routes réservées (cas 5) ---------- */
test("[étape 5] la route admin : admin 200 (tous les clients), client 403, sans jeton 401", async () => {
  const asAdmin = await api.request("GET", "/admin/orders?limit=100", { token: admin });
  assert.equal(asAdmin.status, 200);
  assert.ok(new Set(asAdmin.json.data.map((o: any) => o.userId)).size > 10, "les commandes de tous les clients");

  const asClient = await api.request("GET", "/admin/orders", { token: clientA });
  expectProblem(assert, asClient, 403, "forbidden");
  assert.ok(!("data" in asClient.json));
  expectProblem(assert, await api.request("GET", "/admin/orders"), 401, "unauthenticated");
});

test("[étape 5] un livreur passe SA commande à « livrée » ; un client ne peut pas, un autre livreur non plus", async () => {
  const order = api.db.prepare("SELECT id FROM orders WHERE courier_id = 1 AND status = 'paid' ORDER BY id LIMIT 1").get() as { id: number };
  const owner = (api.db.prepare("SELECT user_id FROM orders WHERE id = ?").get(order.id) as { user_id: number }).user_id;
  const status = () => (api.db.prepare("SELECT status FROM orders WHERE id = ?").get(order.id) as { status: string }).status;

  const byClient = await api.request("PATCH", `/orders/${order.id}`, { token: await api.tokenFor(owner), body: { status: "delivered" } });
  expectProblem(assert, byClient, 403, "forbidden");
  const byOtherCourier = await api.request("PATCH", `/orders/${order.id}`, { token: await api.tokenFor(303), body: { status: "delivered" } });
  expectProblem(assert, byOtherCourier, 404, "not-found");
  assert.equal(status(), "paid", "rien n'a changé");

  const byCourier = await api.request("PATCH", `/orders/${order.id}`, { token: courier1, body: { status: "delivered" } });
  assert.equal(byCourier.status, 200);
  assert.equal(status(), "delivered");
});

test("[étape 5] refus par défaut : toute route de l'application est publique ET listée, ou protégée par un jeton ET une liste de rôles", async () => {
  const { app, PUBLIC_ROUTES } = await import("../src/app.js");
  const { authenticate } = await import("../src/auth/guard.js");
  const top = (app as any).router.stack as any[];
  const authAt = top.findIndex((l) => l.handle === authenticate);
  assert.ok(authAt > 0, "authenticate est monté sur /v1");

  const seen: string[] = [];
  top.forEach((layer, i) => {
    for (const sub of layer.handle?.stack ?? []) {
      if (!sub.route) continue;
      for (const method of Object.keys(sub.route.methods)) {
        const name = `${method.toUpperCase()} /v1${sub.route.path}`;
        seen.push(name);
        if (i < authAt) {
          assert.ok(PUBLIC_ROUTES.includes(name), `${name} est publique sans être déclarée dans PUBLIC_ROUTES`);
        } else {
          const roles = sub.route.stack[0].handle.allowedRoles;
          assert.ok(Array.isArray(roles) && roles.length > 0, `${name} n'a pas de liste de rôles`);
        }
      }
    }
  });
  assert.ok(seen.length >= 20, `toutes les routes sont inspectées (${seen.length})`);
});

/* ---------- Étape 6 : connexion qu'on ne peut pas forcer (cas 2) ---------- */
test("[étape 6] après 5 échecs sur un compte : 429 + Retry-After, même avec le bon mot de passe ; le mot de passe tenté n'est jamais journalisé", async () => {
  const { email, password } = await register();
  const logs: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => { logs.push(args.join(" ")); };
  try {
    const tries = ["essai-1-azerty", "essai-2-soleil", "essai-3-123456", "essai-4-motdepasse", "essai-5-marseille"];
    const statuses: number[] = [];
    for (const t of tries) statuses.push((await api.login(email, t)).status);
    assert.deepEqual(statuses, [401, 401, 401, 401, 401]);

    const sixth = await api.login(email, password); // le BON mot de passe
    expectProblem(assert, sixth, 429, "too-many-login-attempts");
    assert.ok(Number(sixth.headers["retry-after"]) > 0, "Retry-After indique quand réessayer");
    assert.ok(!("accessToken" in sixth.json), "aucun jeton pendant le blocage");

    assert.ok(logs.filter((l) => l.includes("échec de connexion")).length === 5, "chaque échec est journalisé");
    for (const t of tries) assert.ok(!logs.some((l) => l.includes(t)), "le mot de passe tenté n'apparaît pas dans les journaux");
    assert.ok(!logs.some((l) => l.includes(email)), "l'e-mail est masqué dans les journaux");
  } finally {
    console.warn = warn;
  }
  // Un autre compte n'est pas bloqué
  const other = await register();
  assert.equal((await api.login(other.email, other.password)).status, 200);
});

/* ---------- Étape 7 : champs et valeurs vérifiés (cas 6) ---------- */
test("[étape 7] role: admin dans le profil ignoré, quantité négative 422, prix envoyé ignoré, statut inconnu 422", async () => {
  const { email, password } = await register();
  const token = (await api.login(email, password)).json.accessToken;
  const patched = await api.request("PATCH", "/me", { token, body: { firstName: "Zoé-Marie", role: "admin", email: "pirate@exemple.fr" } });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.firstName, "Zoé-Marie");
  const row = api.db.prepare("SELECT role, email FROM users WHERE email = ?").get(email) as { role: string; email: string } | undefined;
  assert.equal(row?.role, "client", "le rôle n'a pas changé");
  assert.equal(row?.email, email, "l'e-mail non plus");

  const before = count("SELECT COUNT(*) AS n FROM orders");
  const d = dish(3);
  const negative = await api.request("POST", "/restaurants/3/orders", { token, body: { items: [{ menuItemId: d.id, quantity: -3 }] } });
  expectProblem(assert, negative, 422, "validation-error");
  assert.equal(negative.json.errors[0].field, "items[0].quantity");
  assert.equal(count("SELECT COUNT(*) AS n FROM orders"), before, "aucune commande créée");

  const cheat = await api.request("POST", "/restaurants/3/orders", {
    token, body: { items: [{ menuItemId: d.id, quantity: 2, unitPriceCents: 1 }], totalCents: 0, prix: 0, status: "paid" },
  });
  assert.equal(cheat.status, 201);
  assert.equal(cheat.json.totalCents, d.price_cents * 2, "prix calculé par le serveur");
  assert.equal(cheat.json.status, "pending", "statut fixé par le serveur");

  const order = api.db.prepare("SELECT id FROM orders WHERE courier_id = 1 AND status = 'paid' ORDER BY id DESC LIMIT 1").get() as { id: number };
  const bad = await api.request("PATCH", `/orders/${order.id}`, { token: courier1, body: { status: "rembourse" } });
  expectProblem(assert, bad, 422, "validation-error");
  assert.equal(bad.json.errors[0].field, "status");
  assert.equal((api.db.prepare("SELECT status FROM orders WHERE id = ?").get(order.id) as { status: string }).status, "paid");
});

/* ---------- Étape 8 : recherche sans injection (cas 7) ---------- */
test("[étape 8] ?q=piz renvoie les pizzerias ; ?q=' OR '1'='1 renvoie 0 résultat ; aucun SQL construit avec du texte reçu", async () => {
  const piz = await api.request("GET", "/restaurants?q=piz");
  assert.equal(piz.status, 200);
  assert.ok(piz.json.data.length > 0);
  assert.ok(piz.json.data.every((r: any) => /piz/i.test(r.name)), "que des pizzerias");

  for (const attack of ["' OR '1'='1", "%' OR '1'='1", "%", "_", "'; DROP TABLE restaurants; --"]) {
    const res = await api.request("GET", `/restaurants?q=${encodeURIComponent(attack)}`);
    assert.equal(res.status, 200);
    assert.equal(res.json.data.length, 0, `« ${attack} » ne doit rien renvoyer`);
  }
  assert.equal(count("SELECT COUNT(*) AS n FROM restaurants"), 20, "la table est intacte");

  // Lecture du code : dans tout appel prepare()/exec(), seules des constantes du code peuvent être interpolées
  const ALLOWED = new Set(["USER_PUBLIC_COLUMNS", "ACCOUNT_COLUMNS", "scope.where", "set", "t"]);
  const dir = join(import.meta.dirname, "..", "src");
  const files = readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith(".ts"));
  for (const f of files) {
    const code = readFileSync(join(dir, f), "utf8");
    for (const m of code.matchAll(/\.(?:prepare|exec)\(\s*`([^`]*)`/g)) {
      for (const [, expr] of m[1].matchAll(/\$\{([^}]+)\}/g)) {
        assert.ok(ALLOWED.has(expr.trim()), `${f} : « \${${expr}} » interpolé dans du SQL`);
      }
    }
    assert.ok(!/(?:prepare|exec)\([^)]*["'`]\s*\+/.test(code), `${f} : SQL construit par concaténation`);
  }
});

/* ---------- Étape 10 : jeton partenaire en lecture seule (cas 4) ---------- */
test("[étape 10] jeton partenaire : lit les commandes de SON restaurant (sans identité client), ne peut ni créer ni payer, ni lire un autre restaurant ; révocable", async () => {
  const issued = await api.request("POST", "/admin/partner-tokens", { token: admin, body: { partnerName: "StatResto", restaurantId: 3, role: "admin" } });
  assert.equal(issued.status, 201);
  assert.equal(issued.json.scope, "orders:read");
  const partner = issued.json.accessToken;
  expectProblem(assert, await api.request("POST", "/admin/partner-tokens", { token: clientA, body: { partnerName: "Pirate", restaurantId: 3 } }), 403, "forbidden");

  const read = await api.request("GET", "/restaurants/3/orders?limit=100", { token: partner });
  assert.equal(read.status, 200);
  assert.ok(read.json.data.length > 0 && read.json.data.every((o: any) => o.restaurantId === 3));
  assert.ok(read.json.data.every((o: any) => !("userId" in o)), "pas d'identifiant client pour le partenaire");

  expectProblem(assert, await api.request("GET", "/restaurants/4/orders", { token: partner }), 403, "forbidden");
  const before = count("SELECT COUNT(*) AS n FROM orders");
  const d = dish(3);
  expectProblem(assert, await api.request("POST", "/restaurants/3/orders", { token: partner, body: { items: [{ menuItemId: d.id, quantity: 1 }] } }), 403, "forbidden");
  const pending = api.db.prepare("SELECT id FROM orders WHERE restaurant_id = 3 AND status = 'pending' LIMIT 1").get() as { id: number };
  expectProblem(assert, await api.request("POST", `/orders/${pending.id}/payments`, { token: partner, headers: { "Idempotency-Key": randomUUID() } }), 403, "forbidden");
  assert.equal(count("SELECT COUNT(*) AS n FROM orders"), before);
  assert.equal(count("SELECT COUNT(*) AS n FROM payments WHERE order_id = ?", pending.id), 0);

  // Révocation : ce partenaire est coupé, un autre ne l'est pas
  const other = (await api.request("POST", "/admin/partner-tokens", { token: admin, body: { partnerName: "Autre", restaurantId: 5 } })).json.accessToken;
  assert.equal((await api.request("DELETE", `/admin/partner-tokens/${issued.json.id}`, { token: admin })).status, 204);
  expectProblem(assert, await api.request("GET", "/restaurants/3/orders", { token: partner }), 401, "token-revoked");
  assert.equal((await api.request("GET", "/restaurants/5/orders", { token: other })).status, 200);
});

/* ---------- Étape 12 (bonus) : écran d'autorisation ---------- */
describe("[étape 12] écran d'autorisation", () => {
  const REDIRECT = "http://localhost:4000/callback";
  const form = (fields: Record<string, string>) => ({
    rawBody: new URLSearchParams(fields).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
  });
  const base = { client_id: "statresto", redirect_uri: REDIRECT, scope: "orders:read", state: "xyz" };

  test("Refuser / Autoriser → jeton limité à CE client → révocation par le client", async () => {
    const page = await api.request("GET", `/oauth/authorize?response_type=code&${new URLSearchParams(base)}`);
    assert.equal(page.status, 200);
    assert.match(page.text, /StatResto souhaite lire vos commandes/);
    assert.match(page.text, /Refuser/);
    assert.match(page.text, /Autoriser/);
    assert.match(String(page.headers["content-security-policy"]), /frame-ancestors 'none'/);

    // Adresse de retour non enregistrée : erreur, jamais de redirection (pas de redirection ouverte)
    const evil = await api.request("GET", `/oauth/authorize?response_type=code&${new URLSearchParams({ ...base, redirect_uri: "https://pirate.example/vol" })}`);
    assert.equal(evil.status, 400);
    assert.equal(evil.headers.location, undefined);

    const { email, password } = await register();
    const denied = await api.request("POST", "/oauth/authorize", form({ ...base, email, password, decision: "deny" }));
    assert.equal(denied.status, 302);
    assert.equal(denied.headers.location, `${REDIRECT}?error=access_denied&state=xyz`);

    const allowed = await api.request("POST", "/oauth/authorize", form({ ...base, email, password, decision: "allow" }));
    assert.equal(allowed.status, 302);
    const back = new URL(allowed.headers.location!);
    assert.equal(back.origin + back.pathname, REDIRECT);
    assert.equal(back.searchParams.get("state"), "xyz");
    const code = back.searchParams.get("code")!;

    const exchange = (secretValue: string) => api.request("POST", "/oauth/token", {
      body: { grant_type: "authorization_code", code, client_id: "statresto", client_secret: secretValue, redirect_uri: REDIRECT },
    });
    expectProblem(assert, await exchange("mauvais-secret"), 401, "oauth-error");
    const tokenRes = await exchange(TEST_SECRETS.OAUTH_CLIENT_SECRET);
    assert.equal(tokenRes.status, 200);
    const partner = tokenRes.json.access_token;

    // Le client passe une commande : le partenaire la voit, et seulement les commandes de ce client
    const me = (await api.request("GET", "/me", { token: (await api.login(email, password)).json.accessToken })).json;
    const userToken = await api.tokenFor(me.id);
    const d = dish(3);
    const created = await api.request("POST", "/restaurants/3/orders", { token: userToken, body: { items: [{ menuItemId: d.id, quantity: 1 }] } });
    const list = await api.request("GET", "/orders", { token: partner });
    assert.equal(list.status, 200);
    assert.deepEqual(list.json.data.map((o: any) => o.id), [created.json.id], "uniquement les commandes de ce client");
    expectProblem(assert, await api.request("GET", "/users/1", { token: partner }), 403, "forbidden");

    // Révocation par le client
    const grants = await api.request("GET", "/me/grants", { token: userToken });
    assert.equal(grants.json.data.length, 1);
    expectProblem(assert, await api.request("DELETE", `/me/grants/${grants.json.data[0].id}`, { token: clientA }), 404, "not-found");
    assert.equal((await api.request("DELETE", `/me/grants/${grants.json.data[0].id}`, { token: userToken })).status, 204);
    expectProblem(assert, await api.request("GET", "/orders", { token: partner }), 401, "token-revoked");

    // Un code ne sert qu'une fois
    expectProblem(assert, await exchange(TEST_SECRETS.OAUTH_CLIENT_SECRET), 400, "oauth-error");
  });
});
