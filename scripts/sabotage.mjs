// Sabotage volontaire (étape 8) : retire une protection dans une COPIE temporaire du projet,
// lance les tests sur cette copie et montre lesquels deviennent rouges. Le vrai code n'est jamais modifié.
// Usage : node scripts/sabotage.mjs <nom>   |   node scripts/sabotage.mjs all   |   node scripts/sabotage.mjs list
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

const ROOT = resolve(import.meta.dirname, "..");

// nom → [fichier, texte d'origine, texte saboté, ce qu'on retire]
const SABOTAGES = {
  idempotence: ["src/routes.ts",
    'router.post("/orders/:id/payments", idempotent, (req, res) => {',
    'router.post("/orders/:id/payments", (req, res) => {',
    "le middleware Idempotency-Key est retiré de la route de paiement"],
  plafond: ["src/routes.ts",
    "limit = Math.min(Number(raw), MAX_LIMIT);",
    "limit = Number(raw);",
    "le plafond de 100 sur ?limit= est retiré"],
  "tout-lire": ["src/routes.ts",
    '.prepare("SELECT * FROM orders WHERE id > ? ORDER BY id LIMIT ?")\n    .all(afterId, limit + 1) as OrderRow[];',
    '.prepare("SELECT * FROM orders WHERE id > ? ORDER BY id")\n    .all(afterId).slice(0, limit + 1) as OrderRow[];',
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
    '  const order = db.prepare("SELECT * FROM orders WHERE id = ?").get(id) as OrderRow | undefined;\n  if (!order) throw notFound("La commande", id);\n\n  const items',
    '  const order = db.prepare("SELECT * FROM orders WHERE id = ?").get(id) as OrderRow | undefined;\n\n  const items',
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
    'app.use(apiRateLimit);\napp.use(express.json({ limit: "100kb" }));\napp.use("/v1", router);',
    'app.use(express.json({ limit: "100kb" }));\napp.use("/v1", (req, _res, next) => { db.prepare("SELECT 1").get(); next(); });\napp.use(apiRateLimit);\napp.use("/v1", router);',
    "le compteur est placé après un accès à la base"],
  "livreur-sans-limite": ["src/couriers.ts",
    'courierRouter.put("/couriers/:id/location", courierRateLimit, (req, res) => {',
    'courierRouter.put("/couriers/:id/location", (req, res) => {',
    "la limite par livreur est retirée (étape 9)"],
};

function run(name) {
  const [file, from, to, what] = SABOTAGES[name];
  const dir = mkdtempSync(join(tmpdir(), "miamzy-sabotage-"));
  try {
    for (const f of ["src", "test", "package.json", "tsconfig.json"]) cpSync(join(ROOT, f), join(dir, f), { recursive: true });
    symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"));

    const path = join(dir, file);
    let code = readFileSync(path, "utf8");
    const froms = [from].flat(), tos = [to].flat();
    froms.forEach((f, i) => {
      if (!code.includes(f)) throw new Error(`Sabotage « ${name} » : texte d'origine introuvable dans ${file} (le code a changé ?)`);
      code = code.replace(f, tos[i]);
    });
    if (name === "compteur-apres") code = code.replace('import express from "express";', 'import express from "express";\nimport { db } from "./db.js";');
    writeFileSync(path, code);

    const r = spawnSync(process.execPath, ["--import", "tsx", "--test", "--test-reporter=spec", "test/api.test.ts", "test/rate-limit.test.ts", "test/couriers.test.ts"],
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
