// Sabotage volontaire (étape 8) : retire une protection dans une COPIE temporaire du projet,
// lance les tests sur cette copie et montre lesquels deviennent rouges. Le vrai code n'est jamais modifié.
// Usage : node scripts/sabotage.mjs <nom>   |   node scripts/sabotage.mjs all   |   node scripts/sabotage.mjs list
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

const ROOT = resolve(import.meta.dirname, "..");

// nom → [fichier, texte d'origine, texte saboté, ce qu'on retire]
const SABOTAGES = {
  idempotence: ["src/routes.ts",
    'routes.post("/orders/:id/payments", ["client"], idempotent, (req, res) => {',
    'routes.post("/orders/:id/payments", ["client"], (req, res) => {',
    "le middleware Idempotency-Key est retiré de la route de paiement"],
  plafond: ["src/routes.ts",
    "limit = Math.min(Number(raw), MAX_LIMIT);",
    "limit = Number(raw);",
    "le plafond de 100 sur ?limit= est retiré"],
  "tout-lire": ["src/routes.ts",
    ".prepare(`SELECT * FROM orders WHERE id > ? AND ${scope.where} ORDER BY id LIMIT ?`)\n    .all(afterId, ...scope.params, limit + 1) as OrderRow[];",
    ".prepare(`SELECT * FROM orders WHERE id > ? AND ${scope.where} ORDER BY id`)\n    .all(afterId, ...scope.params).slice(0, limit + 1) as OrderRow[];",
    "la liste lit toute la table puis découpe en mémoire (cas 3)"],
  fuite: ["src/dto.ts",
    ['export const USER_PUBLIC_COLUMNS = "id, first_name, created_at";', "  firstName: u.first_name,"],
    ['export const USER_PUBLIC_COLUMNS = "id, first_name, created_at, email";', "  firstName: u.first_name,\n  contact: (u as any).email,"],
    "l'e-mail est ajouté aux colonnes lues ET au profil, sous le nom « contact »"],
  "select-etoile": ["src/routes.ts",
    "db.prepare(`SELECT ${USER_PUBLIC_COLUMNS} FROM users WHERE id = ?`).get(id) as UserPublicRow | undefined;\n  if (!user) throw notFound(\"L'utilisateur\", id);\n  res.json(toUserProfile(user));",
    "db.prepare(`SELECT * FROM users WHERE id = ?`).get(id) as UserPublicRow | undefined;\n  if (!user) throw notFound(\"L'utilisateur\", id);\n  res.json(user);",
    "le profil renvoie la ligne brute de la base, sans DTO (cas 5)"],
  "404": ["src/routes.ts",
    '  if (!order) throw notFound("La commande", id);\n\n  const items',
    '\n  const items',
    "la vérification « commande introuvable » est retirée (cas 10)"],
  "json-500": ["src/errors.ts",
    'if (e?.type === "entity.parse.failed") {',
    'if (false) {',
    "le JSON illisible n'est plus rattrapé : il tombe en 500"],
  "prix-client": ["src/routes.ts",
    "  const totalCents = subtotalCents - discountCents;",
    "  const totalCents = body.totalCents ?? subtotalCents - discountCents;",
    "le total envoyé par le client est accepté"],
  "double-remise": ["src/routes.ts",
    "  const debitOk = fakeBankDebit(order.total_cents);",
    "  order.total_cents -= order.discount_cents; // remise « appliquée » au paiement\n  const debitOk = fakeBankDebit(order.total_cents);",
    "la remise est appliquée une 2e fois au paiement (cas 9)"],
  "compteur-apres": ["src/app.ts",
    'app.use(apiRateLimit);\napp.use(express.json({ limit: "100kb" }));',
    'app.use(express.json({ limit: "100kb" }));\napp.use("/v1", (req, _res, next) => { db.prepare("SELECT 1").get(); next(); });\napp.use(apiRateLimit);',
    "le compteur est placé après un accès à la base"],
  "livreur-sans-limite": ["src/couriers.ts",
    'routes.put("/couriers/:id/location", ["courier"], ownLocationOnly, courierRateLimit, (req, res) => {',
    'routes.put("/couriers/:id/location", ["courier"], ownLocationOnly, (req, res) => {',
    "la limite par livreur est retirée (étape 9)"],

  // ----- Bloc 2 : chaque protection retirée doit faire passer un test de sécurité au rouge -----
  "role-envoye": ["src/auth/routes.ts",
    '  const role: UserRole = "client"; // jamais lu dans la requête',
    '  const role: UserRole = (b.role as UserRole) ?? "client";',
    "étape 1 : l'inscription accepte le rôle envoyé par le client"],
  "jeton-lu": ["src/auth/tokens.ts",
    "    ({ payload } = await jwtVerify(token, jwtSecret(), { algorithms: [ALG], issuer: ISSUER, audience: AUDIENCE }));",
    '    payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()); // lu, pas vérifié (cas 3)',
    "étape 3 : le jeton est décodé sans vérifier sa signature"],
  "message-bavard": ["src/auth/routes.ts",
    '    throw new ApiError(401, "invalid-credentials", "Identifiants incorrects", "E-mail ou mot de passe incorrect.");',
    '    throw new ApiError(401, "invalid-credentials", "Identifiants incorrects", user ? "Mot de passe incorrect." : "Aucun compte avec cet e-mail.");',
    "étape 2 : le message dit si le compte existe (cas 2)"],
  "commandes-de-tous": ["src/routes.ts",
    '  return { where: "user_id = ?", params: [auth.userId] };\n}',
    '  return { where: "1 = 1", params: [] };\n}',
    "étape 4 : un client voit les commandes de tout le monde (cas 1)"],
  "paiement-d-un-autre": ["src/routes.ts",
    '.prepare("SELECT * FROM orders WHERE id = ? AND user_id = ?").get(id, me.userId)',
    '.prepare("SELECT * FROM orders WHERE id = ?").get(id)',
    "étape 4 : on peut payer la commande d'un autre"],
  "admin-ouvert": ["src/admin.ts",
    'routes.get("/admin/orders", ["admin"], (req, res) => {',
    'routes.get("/admin/orders", ["admin", "client"], (req, res) => {',
    "étape 5 : la route admin est ouverte aux clients (cas 5)"],
  "route-sans-garde": ["src/app.ts",
    'app.use("/v1", publicAuthRouter, publicRestaurantRouter, publicOAuthRouter);',
    'app.use("/v1", publicAuthRouter, publicRestaurantRouter, publicOAuthRouter, adminRouter);',
    "étape 5 : un routeur est monté AVANT authenticate (route ouverte par oubli)"],
  "pas-de-blocage": ["src/auth/routes.ts",
    "  assertNotLocked(email, ip, (k, v) => res.set(k, v));",
    "",
    "étape 6 : plus de blocage après 5 échecs (cas 2)"],
  "mot-de-passe-journalise": ["src/auth/routes.ts",
    "    recordFailure(email, ip);\n    res.set",
    "    recordFailure(email, ip);\n    console.warn(`[auth] mot de passe tenté : ${b.password}`);\n    res.set",
    "étape 6 : le mot de passe tenté est écrit dans les journaux"],
  "role-modifiable": ["src/auth/routes.ts",
    'const EDITABLE = { firstName: "first_name", lastName: "last_name", phone: "phone" } as const;',
    'const EDITABLE = { firstName: "first_name", lastName: "last_name", phone: "phone", role: "role" } as const;',
    "étape 7 : le rôle devient modifiable par le profil (cas 6)"],
  "statut-libre": ["src/routes.ts",
    "  if (!ORDER_STATUSES.includes(body.status)) {",
    "  if (false) {",
    "étape 7 : n'importe quel statut est accepté"],
  injection: ["src/restaurants.ts",
    "WHERE name LIKE ? ESCAPE '\\\\' ORDER BY name, id LIMIT ?\")\n    .all(pattern, MAX_RESULTS)",
    "WHERE name LIKE '%\" + q + \"%' ORDER BY name, id LIMIT ?\")\n    .all(MAX_RESULTS)",
    "étape 8 : la recherche colle le texte reçu dans la requête SQL (cas 7)"],
  // Deux barrières : la liste de rôles ET currentUser() (qui refuse les jetons partenaires). On retire les deux.
  "partenaire-ecrit": ["src/routes.ts",
    ['routes.post("/restaurants/:restaurantId/orders", ["client"], (req, res) => {\n  const me = currentUser(req);'],
    ['routes.post("/restaurants/:restaurantId/orders", ["client", "partner"], (req, res) => {\n  const me = req.auth as any;'],
    "étape 10 : le jeton partenaire peut créer des commandes"],
  "autre-restaurant": ["src/restaurants.ts",
    '  if (auth.kind === "grant" && auth.restaurantId !== restaurantId) {',
    "  if (false) {",
    "étape 10 : le partenaire lit les commandes de n'importe quel restaurant"],
  "revocation-ignoree": ["src/auth/tokens.ts",
    "    if (g && g.revoked_at === null && g.expires_at > new Date().toISOString()) {",
    "    if (g) {",
    "étapes 10 et 12 : un accès révoqué continue de marcher"],
};

function run(name) {
  const [file, from, to, what] = SABOTAGES[name];
  const dir = mkdtempSync(join(tmpdir(), "miamzy-sabotage-"));
  try {
    for (const f of ["src", "test", "package.json", "tsconfig.json"]) cpSync(join(ROOT, f), join(dir, f), { recursive: true });
    // « junction » : lien de dossier autorisé sous Windows sans droits administrateur
    symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"), "junction");

    const path = join(dir, file);
    let code = readFileSync(path, "utf8");
    const froms = [from].flat(), tos = [to].flat();
    froms.forEach((f, i) => {
      if (!code.includes(f)) throw new Error(`Sabotage « ${name} » : texte d'origine introuvable dans ${file} (le code a changé ?)`);
      code = code.replace(f, tos[i]);
    });
    if (name === "compteur-apres") code = code.replace('import express from "express";', 'import express from "express";\nimport { db } from "./db.js";');
    writeFileSync(path, code);

    const r = spawnSync(process.execPath, ["--import", "tsx", "--test", "--test-reporter=spec", "test/api.test.ts", "test/rate-limit.test.ts", "test/couriers.test.ts", "test/security.test.ts"],
      { cwd: dir, encoding: "utf8" });
    const out = r.stdout + r.stderr;
    const failed = [...out.matchAll(/^\s*✖ (.+?) \(\d/gm)].map((m) => m[1]).filter((t, i, a) => a.indexOf(t) === i && !/^failing tests/.test(t));
    const reason = out.match(/(?:AssertionError|Error)[^\n]*\n?[^\n]*/)?.[0]?.trim();
    console.log(`\n== Sabotage « ${name} » : ${what}`);
    console.log(`   (${file})`);
    if (r.status === 0) console.log("   ⚠️  TOUS LES TESTS SONT VERTS : cette protection n'est pas couverte");
    else {
      for (const t of failed) console.log(`   ✖ ROUGE : ${t}`);
      if (reason) console.log(`   raison : ${reason.slice(0, 160)}`);
    }
    return r.status !== 0;
  } finally {
    // On détache le lien AVANT de supprimer la copie : le vrai node_modules n'est jamais touché
    try { unlinkSync(join(dir, "node_modules")); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
}

const arg = process.argv[2];
if (!arg || arg === "list") {
  console.log("Sabotages disponibles :");
  for (const [n, [, , , w]] of Object.entries(SABOTAGES)) console.log(`  ${n.padEnd(15)} ${w}`);
} else {
  const names = arg === "all" ? Object.keys(SABOTAGES) : [arg];
  for (const n of names) if (!SABOTAGES[n]) { console.error(`Sabotage inconnu : ${n}`); process.exit(2); }
  const caught = names.filter(run).length;
  console.log(`\n${caught}/${names.length} sabotage(s) détecté(s) par les tests`);
  process.exitCode = caught === names.length ? 0 : 1;
}
