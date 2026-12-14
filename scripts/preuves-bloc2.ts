/**
 * Bloc 2 : produit les preuves des étapes 1 à 10 et 12 dans preuves/bloc2/.
 * Lance sa propre API sur une base en mémoire (le même seed que `npm run seed`), avec des secrets
 * aléatoires générés pour l'occasion : les jetons affichés ne valent rien en dehors de ce script.
 *
 *   npm run preuves:bloc2
 */
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { execSync } from "node:child_process";
import { randomUUID, randomBytes } from "node:crypto";
import { SignJWT } from "jose";
import { startApi, TEST_SECRETS } from "../test/helpers.js";

const OUT = "preuves/bloc2";
mkdirSync(OUT, { recursive: true });

const api = await startApi();
type Opts = Parameters<typeof api.request>[2];

let buf: string[] = [];
const say = (...lines: string[]) => buf.push(...lines);
const save = (file: string) => { writeFileSync(`${OUT}/${file}`, buf.join("\n") + "\n"); console.log(`→ ${OUT}/${file}`); buf = []; };

const short = (t: string) => (t.length > 40 ? `${t.slice(0, 24)}…${t.slice(-12)}` : t);
function trimJson(v: any): any {
  if (Array.isArray(v)) return v.length > 3 ? [...v.slice(0, 3).map(trimJson), `… ${v.length - 3} de plus`] : v.map(trimJson);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, typeof x === "string" && x.length > 60 && /token/i.test(k) ? short(x) : trimJson(x)]));
  return v;
}

/** Une requête et sa réponse, comme `curl -i`. */
async function call(label: string, method: string, path: string, opts: Opts = {}, shownBody?: unknown) {
  const res = await api.request(method, path, opts);
  say("", `### ${label}`, `> ${method} /v1${path}`);
  if (opts?.token) say(`> Authorization: Bearer ${short(opts.token)}`);
  for (const [k, v] of Object.entries(opts?.headers ?? {})) say(`> ${k}: ${v}`);
  if (opts?.body !== undefined) say(`> ${JSON.stringify(shownBody ?? opts.body)}`);
  if (opts?.rawBody !== undefined) say(`> ${opts.rawBody.replace(/password=[^&]*/, "password=••••••••")}`);
  say(`< HTTP/1.1 ${res.status}`);
  for (const h of ["content-type", "location", "retry-after", "www-authenticate", "content-security-policy", "x-frame-options"]) {
    if (res.headers[h]) say(`< ${h}: ${res.headers[h]}`);
  }
  if (res.json !== undefined) say(JSON.stringify(trimJson(res.json), null, 2));
  else if (res.text) say(res.text.length > 300 ? `${res.text.slice(0, 300)}… (${res.text.length} caractères)` : res.text);
  return res;
}

const decode = (t: string) => JSON.parse(Buffer.from(t.split(".")[1], "base64url").toString());
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const table = (rows: Record<string, unknown>[]) => {
  const cols = Object.keys(rows[0]);
  const w = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c] ?? "NULL").length)));
  const line = (vals: string[]) => vals.map((v, i) => v.padEnd(w[i])).join(" | ");
  return [line(cols), w.map((n) => "-".repeat(n)).join("-+-"), ...rows.map((r) => line(cols.map((c) => String(r[c] ?? "NULL"))))];
};
const header = (title: string, what: string[]) => say(`# ${title}`, "", ...what.map((w) => `- ${w}`), "", `Généré par \`npm run preuves:bloc2\` le ${new Date().toISOString()}`);

const D = TEST_SECRETS.DEMO_PASSWORD;
const emailA = api.emailOf(4), emailB = api.emailOf(5);

/* =============== Étape 1 =============== */
header("Étape 1 — Des comptes et des rôles", [
  "Une route d'inscription crée un compte avec le rôle client, quoi qu'on envoie",
  "En base, aucun mot de passe n'est lisible",
  "Le mot de passe n'apparaît dans aucune réponse de l'API",
  "Le jeu de données contient au moins 2 clients, 1 livreur, 1 admin",
]);
say("", "## Comptes par rôle (table users)", "", ...table(api.db.prepare("SELECT role, COUNT(*) AS comptes FROM users GROUP BY role ORDER BY role").all() as any));
say("", "## Capture de la table users (extrait : 2 clients, 1 livreur, l'admin)", "",
  ...table(api.db.prepare(`SELECT id, email, role, courier_id, substr(password_hash, 1, 52) || '…' AS password_hash FROM users
    WHERE id IN (4, 5, 301, 302) ORDER BY id`).all() as any));
say("", "Format du hash : Argon2id, $argon2id$v=19$m=65536,t=3,p=4$<sel>$<hash> (64 Mo, 3 passes, sel aléatoire unique par compte). Aucune colonne ne contient le mot de passe.");
const password = `Mot-de-passe-${randomBytes(4).toString("hex")}`;
const email = `zoe.${randomUUID().slice(0, 8)}@exemple.fr`;
const reg = await call("Inscription en envoyant role: admin, isAdmin: true et id: 1", "POST", "/auth/register", {
  body: { email, password, firstName: "Zoé", lastName: "Martin", phone: "06 12 34 56 78", role: "admin", isAdmin: true, id: 1 },
});
const zoe = api.db.prepare("SELECT id, email, role, substr(password_hash, 1, 52) || '…' AS password_hash FROM users WHERE email = ?").get(email) as any;
say("", "En base après l'inscription :", "", ...table([zoe]));
const zoeToken = (await api.login(email, password)).json.accessToken;
const me = await call("Mon compte (GET /v1/me)", "GET", "/me", { token: zoeToken });
say("", `Le mot de passe « ${password} » apparaît-il dans une réponse ? inscription : ${reg.text.includes(password) ? "OUI" : "non"}, /me : ${me.text.includes(password) ? "OUI" : "non"}.`,
  `Le hash apparaît-il dans une réponse ? ${reg.text.includes("$argon2") || me.text.includes("$argon2") ? "OUI" : "non"}.`);
save("etape01-comptes-et-roles.txt");

/* =============== Étape 2 =============== */
header("Étape 2 — Une connexion qui rend un jeton", [
  "Bons identifiants : 200 et un jeton signé, valable 15 minutes au plus",
  "Mauvais identifiants : 401, avec le même message que le compte existe ou non",
  "Toutes les routes du TP 1 répondent 401 sans jeton",
  "Un jeton expiré : 401",
]);
const ok = await call("Connexion, bons identifiants", "POST", "/auth/login", { body: { email: emailA, password: D } },
  { email: emailA, password: "<mot de passe de démo>" });
const claims = decode(ok.json.accessToken);
say("", "Contenu du jeton, une fois décodé :", JSON.stringify(JSON.parse(Buffer.from(ok.json.accessToken.split(".")[0], "base64url").toString())),
  JSON.stringify(claims, null, 2), `Durée de vie : exp - iat = ${claims.exp - claims.iat} s (≤ 900 s = 15 min). Ni e-mail, ni nom, ni mot de passe.`);
await call("Mauvais mot de passe, compte existant", "POST", "/auth/login", { body: { email: emailB, password: "azerty" } });
await call("Compte inexistant", "POST", "/auth/login", { body: { email: "inconnu@mail.fr", password: "azerty" } });
say("", "→ Même code, même message : l'attaquant ne sait pas si le compte existe (cas 2).");
say("", "## Les routes du TP 1 sans jeton");
for (const [m, p] of [["GET", "/orders"], ["GET", "/orders/1"], ["POST", "/restaurants/3/orders"], ["POST", "/orders/1/payments"], ["GET", "/users/1"]]) {
  const r = await api.request(m, p, { body: m === "POST" ? {} : undefined });
  say(`${m.padEnd(4)} /v1${p.padEnd(24)} → ${r.status} ${r.json?.type}`);
}
await call("Détail d'un appel sans jeton", "GET", "/orders");
process.env.JWT_TTL_SECONDS = "1"; // durée configurable : on ne va pas attendre 15 minutes
const fast = (await api.login(emailA, D)).json.accessToken;
process.env.JWT_TTL_SECONDS = "900";
say("", "## Jeton expiré", "", "JWT_TTL_SECONDS=1, connexion, puis attente de 2 s :");
await new Promise((r) => setTimeout(r, 2100));
await call("Appel avec le jeton expiré", "GET", "/orders", { token: fast });
save("etape02-connexion.txt");

/* =============== Étape 3 =============== */
header("Étape 3 — Un jeton qu'on ne peut pas modifier (incident 3)", [
  "Un jeton dont on a changé le rôle à la main : 401",
  "Un jeton sans signature : 401",
  "Un jeton signé avec une autre clé : 401",
]);
const clientA = await api.tokenFor(4);
const [h, , sig] = clientA.split(".");
const forged = { ...decode(clientA), role: "admin" };
say("", "Jeton d'origine (client 4) :", JSON.stringify(decode(clientA)), "Charge utile modifiée à la main :", JSON.stringify(forged));
const tampered = `${h}.${b64(forged)}.${sig}`;
const none = `${b64({ alg: "none", typ: "JWT" })}.${b64(forged)}.`;
const otherKey = await new SignJWT({ typ: "user", role: "admin" }).setProtectedHeader({ alg: "HS256" }).setSubject("4")
  .setIssuer("miamzy-api").setAudience("miamzy").setIssuedAt().setExpirationTime("5m").sign(randomBytes(48));
await call("1. Rôle changé en admin, signature d'origine gardée", "GET", "/admin/orders", { token: tampered });
await call("2. alg: none, sans signature", "GET", "/admin/orders", { token: none });
say(`   (en-tête du jeton : ${JSON.stringify({ alg: "none", typ: "JWT" })}, signature vide)`);
await call("3. Signé avec une autre clé (HS256, 384 bits aléatoires)", "GET", "/admin/orders", { token: otherKey });
say("", "La ligne qui VÉRIFIE (src/auth/tokens.ts) :",
  "    ({ payload } = await jwtVerify(token, jwtSecret(), { algorithms: [ALG], issuer: ISSUER, audience: AUDIENCE }));",
  "Un seul algorithme accepté (HS256) : « none » est refusé avant même de regarder la signature.");
save("etape03-jeton-falsifie.txt");

/* =============== Étape 4 =============== */
header("Étape 4 — Chacun ses commandes (cas 1)", [
  "La liste des commandes ne contient que celles du client connecté",
  "Consulter la commande d'un autre : 404",
  "Consulter le profil d'un autre : même réponse",
  "Payer la commande d'un autre : refusé",
]);
const clientB = await api.tokenFor(5);
const orderA = api.db.prepare("SELECT id FROM orders WHERE user_id = 4 AND status = 'pending' ORDER BY id LIMIT 1").get() as { id: number };
const orderB = api.db.prepare("SELECT id FROM orders WHERE user_id = 5 AND status = 'pending' ORDER BY id LIMIT 1").get() as { id: number };
say("", `Client A = utilisateur 4 (${emailA}), client B = utilisateur 5 (${emailB}).`,
  `Commande ${orderA.id} : à A. Commande ${orderB.id} : à B.`);
for (const [who, token, mine, theirs, other] of [["A", clientA, orderA.id, orderB.id, 5], ["B", clientB, orderB.id, orderA.id, 4]] as const) {
  say("", `## Client ${who}`);
  const list = await api.request("GET", "/orders?limit=100", { token });
  say("", `GET /v1/orders?limit=100 → ${list.status}, ${list.json.data.length} commandes, userId présents : ${[...new Set(list.json.data.map((o: any) => o.userId))].join(", ")}`);
  await call(`${who} lit SA commande`, "GET", `/orders/${mine}`, { token });
  await call(`${who} lit la commande de l'autre`, "GET", `/orders/${theirs}`, { token });
  await call(`${who} lit une commande inexistante`, "GET", "/orders/999999", { token });
  await call(`${who} lit le profil de l'autre`, "GET", `/users/${other}`, { token });
  await call(`${who} paie la commande de l'autre`, "POST", `/orders/${theirs}/payments`, { token, headers: { "Idempotency-Key": randomUUID() } });
}
say("", `Paiements en base pour ces deux commandes : ${(api.db.prepare("SELECT COUNT(*) AS n FROM payments WHERE order_id IN (?, ?)").get(orderA.id, orderB.id) as any).n}`,
  "404 plutôt que 403 : la réponse est la même qu'une commande inexistante, l'attaquant n'apprend même pas qu'elle existe.");
save("etape04-chacun-ses-commandes.txt");

/* =============== Étape 5 =============== */
header("Étape 5 — Des routes réservées (cas 5)", [
  "Une route admin liste toutes les commandes de tous les clients",
  "Appelée par un client : 403 ; sans jeton : 401",
  "Un livreur peut passer une commande à « livrée », un client non",
]);
const admin = await api.tokenFor(301);
const adm = await call("Admin", "GET", "/admin/orders?limit=100", { token: admin });
say(`(${adm.json.data.length} commandes de ${new Set(adm.json.data.map((o: any) => o.userId)).size} clients différents sur cette page)`);
await call("Client", "GET", "/admin/orders", { token: clientA });
await call("Sans jeton", "GET", "/admin/orders");
const toDeliver = api.db.prepare("SELECT id, user_id FROM orders WHERE courier_id = 1 AND status = 'paid' ORDER BY id LIMIT 1").get() as { id: number; user_id: number };
say("", "## Passer une commande à « livrée »", `Commande ${toDeliver.id} : payée, livrée par le livreur n° 1 (compte 302), passée par le client ${toDeliver.user_id}.`);
await call("Le client propriétaire essaie", "PATCH", `/orders/${toDeliver.id}`, { token: await api.tokenFor(toDeliver.user_id), body: { status: "delivered" } });
await call("Un autre livreur (n° 2) essaie", "PATCH", `/orders/${toDeliver.id}`, { token: await api.tokenFor(303), body: { status: "delivered" } });
await call("Le livreur n° 1", "PATCH", `/orders/${toDeliver.id}`, { token: await api.tokenFor(302), body: { status: "delivered" } });
say("", "Refus par défaut : src/app.ts monte `authenticate` sur tout /v1 après les 6 routes publiques, et chaque route",
  "protégée est déclarée par secureRouter() avec sa liste de rôles (obligatoire). Un test parcourt toutes les routes",
  "de l'application et échoue si l'une d'elles échappe à ces deux règles.");
save("etape05-routes-reservees.txt");

/* =============== Étape 6 =============== */
header("Étape 6 — Une connexion qu'on ne peut pas forcer (incident 2)", [
  "Après 5 échecs sur le même compte : 429, avec l'en-tête Retry-After",
  "Pendant le blocage, même le bon mot de passe est refusé",
  "Les échecs sont notés dans les journaux du serveur, sans le mot de passe tenté",
]);
const victim = api.emailOf(6);
const logs: string[] = [];
const warn = console.warn;
console.warn = (...a: unknown[]) => { logs.push(a.join(" ")); };
for (const [i, pw] of ["123456", "azerty", "motdepasse", "soleil2026", "marseille13"].entries()) {
  await call(`Essai ${i + 1} : « ${pw} »`, "POST", "/auth/login", { body: { email: victim, password: pw } });
}
const sixth = await call("Essai 6 : le BON mot de passe", "POST", "/auth/login", { body: { email: victim, password: D } },
  { email: victim, password: "<le bon mot de passe>" });
console.warn = warn;
say("", "## Journaux du serveur pendant ces 6 appels", "", ...logs.map((l) => `    ${l}`),
  "", `Un mot de passe tenté apparaît-il dans les journaux ? ${["123456", "azerty", "motdepasse", "soleil2026", "marseille13", D].some((p) => logs.some((l) => l.includes(p))) ? "OUI" : "non"}.`,
  `6e appel : ${sixth.status}, Retry-After = ${sixth.headers["retry-after"]} s.`);
save("etape06-force-brute.txt");

/* =============== Étape 7 =============== */
header("Étape 7 — Des champs et des valeurs vérifiés (cas 6)", [
  "Modifier son profil en envoyant \"role\": \"admin\" : le rôle ne change pas",
  "Créer une commande avec une quantité négative : 422",
  "Créer une commande en envoyant son propre prix : le prix envoyé est ignoré",
  "Un statut de commande qui n'existe pas : 422",
]);
await call("1. Profil : prénom + role admin + e-mail", "PATCH", "/me", { token: zoeToken, body: { firstName: "Zoé-Marie", role: "admin", email: "pirate@exemple.fr" } });
say(`   En base : ${JSON.stringify(api.db.prepare("SELECT first_name, role, email FROM users WHERE id = ?").get(zoe.id))}`);
const dish = api.db.prepare("SELECT id, name, price_cents FROM menu_items WHERE restaurant_id = 3 ORDER BY id LIMIT 1").get() as any;
await call("2. Quantité négative", "POST", "/restaurants/3/orders", { token: clientA, body: { items: [{ menuItemId: dish.id, quantity: -3 }] } });
say(`   Prix du plat ${dish.id} (« ${dish.name} ») au menu : ${dish.price_cents} centimes.`);
await call("3. Prix envoyé par le client (totalCents: 1, unitPriceCents: 1, status: paid)", "POST", "/restaurants/3/orders", {
  token: clientA, body: { items: [{ menuItemId: dish.id, quantity: 2, unitPriceCents: 1 }], totalCents: 1, status: "paid" } });
const paidOrder = api.db.prepare("SELECT id FROM orders WHERE courier_id = 1 AND status = 'paid' ORDER BY id LIMIT 1").get() as { id: number };
await call("4. Statut inexistant (livreur n° 1, sa commande)", "PATCH", `/orders/${paidOrder.id}`, { token: await api.tokenFor(302), body: { status: "rembourse" } });
save("etape07-champs-et-valeurs.txt");

/* =============== Étape 8 =============== */
header("Étape 8 — Une recherche sans injection (cas 7)", [
  "Une route cherche les restaurants par nom : ?q=piz renvoie les pizzerias",
  "?q=' OR '1'='1 renvoie 0 résultat, pas toute la table",
  "Aucune requête du projet n'est construite en collant du texte reçu",
]);
await call("?q=piz", "GET", "/restaurants?q=piz");
await call("?q=' OR '1'='1", "GET", `/restaurants?q=${encodeURIComponent("' OR '1'='1")}`);
await call("?q=%' OR '1'='1 (variante du cas 7)", "GET", `/restaurants?q=${encodeURIComponent("%' OR '1'='1")}`);
say("", `Restaurants en base : ${(api.db.prepare("SELECT COUNT(*) AS n FROM restaurants").get() as any).n}.`,
  "", "## La ligne qui construit la requête (src/restaurants.ts)", "",
  ...readFileSync("src/restaurants.ts", "utf8").split("\n").filter((l) => /const pattern|db\.prepare\("SELECT id, name|\.all\(pattern/.test(l)).map((l) => `    ${l.trim()}`),
  "", "Le texte reçu part en paramètre (?) : la base le traite comme une donnée, jamais comme du SQL.",
  "", "## Toutes les requêtes du projet : aucune interpolation de texte reçu", "",
  "Interpolations ${…} trouvées dans des appels prepare()/exec() de src/ :");
for (const f of ["routes.ts", "auth/routes.ts", "seed.ts"]) {
  for (const m of readFileSync(`src/${f}`, "utf8").matchAll(/\.(?:prepare|exec)\(\s*`([^`]*)`/g)) {
    for (const [, e] of m[1].matchAll(/\$\{([^}]+)\}/g)) say(`    src/${f} : \${${e}}`);
  }
}
say("", "Toutes sont des constantes du code : USER_PUBLIC_COLUMNS et ACCOUNT_COLUMNS (listes de colonnes),",
  "scope.where (fragment fixe choisi selon le rôle du jeton), set (noms de colonnes tirés de la liste blanche",
  "EDITABLE), t (nom de table écrit en dur dans seed.ts). Le test « [étape 8] » échoue si une autre apparaît.");
save("etape08-recherche-sans-injection.txt");

/* =============== Étape 9 =============== */
header("Étape 9 — Aucun secret dans le code", [
  "La clé de signature et le mot de passe de la base ne sont nulle part dans le code",
  "Le fichier de secrets est ignoré par Git, un fichier d'exemple sans valeurs est fourni",
  "L'historique Git ne contient aucun secret",
  "La clé de signature fait au moins 32 caractères aléatoires",
]);
const sh = (cmd: string) => { try { return execSync(cmd, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch (e: any) { return (e.stdout ?? "").trim(); } };
say("", "## Les secrets du projet", "",
  "| Secret | Où il vit |", "|---|---|",
  "| JWT_SECRET (clé de signature HS256) | .env / variables d'environnement du serveur |",
  "| ADMIN_PASSWORD, DEMO_PASSWORD (comptes de démo) | .env, lus uniquement par le seed |",
  "| OAUTH_CLIENT_SECRET (StatResto) | .env ; en base seulement son empreinte SHA-256 |",
  "| Mot de passe de la base | aucun : SQLite est un fichier local (DB_PATH). Avec PostgreSQL il irait dans DATABASE_URL, dans .env |");
say("", "## .env est ignoré par Git", "", `$ git check-ignore -v .env`, `${sh("git check-ignore -v .env") || "(non ignoré !)"}`,
  "", "$ cat .env.example", ...readFileSync(".env.example", "utf8").trimEnd().split("\n").map((l) => `    ${l}`));
if (existsSync(".env")) {
  const env = Object.fromEntries(readFileSync(".env", "utf8").split("\n").filter((l) => /^\w+=./.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
  const secrets = ["JWT_SECRET", "ADMIN_PASSWORD", "DEMO_PASSWORD", "OAUTH_CLIENT_SECRET"].filter((k) => env[k]);
  say("", "## Les VALEURS du .env local cherchées dans tout l'historique et dans les fichiers suivis", "");
  for (const k of secrets) {
    const v = env[k];
    const inHistory = sh(`git log --all -p -S"${v}" --format=%h`);
    const inFiles = sh(`git grep -c -F "${v}"`);
    say(`${k.padEnd(20)} (${v.length} car.) : historique ${inHistory ? "TROUVÉ " + inHistory : "0 commit"}, fichiers suivis ${inFiles ? "TROUVÉ" : "0 fichier"}`);
  }
  say("", `Longueur de JWT_SECRET : ${env.JWT_SECRET?.length} caractères (48 octets de crypto.randomBytes, en base64url).`);
}
// Le filtre est fait ici en JavaScript (pas de grep via le shell : les guillemets imbriqués fausseraient le résultat)
const PATTERN = /(password|passwd|secret|api[_-]?key|token)\s*[:=]\s*["'][^"'$]{6,}["']|BEGIN [A-Z ]*PRIVATE KEY|SG\.[A-Za-z0-9_-]{10,}|AKIA[0-9A-Z]{16}/i;
const history = execSync("git log --all -p --format=commit:%h", { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
let commit = "";
const hits: string[] = [];
for (const line of history.split("\n")) {
  if (line.startsWith("commit:")) commit = line.slice(7);
  else if (line.startsWith("+") && PATTERN.test(line)) hits.push(`${commit} ${line.slice(0, 150)}`);
}
say("", "## Recherche de motifs de secrets dans TOUT l'historique Git", "",
  `Lignes ajoutées par un commit (git log --all -p) qui correspondent à : ${PATTERN.source}`,
  `${history.split("\n").length} lignes d'historique lues, ${hits.length} correspondance(s) :`,
  ...(hits.length ? hits.map((h) => `    ${h}`) : ["    (aucune)"]));
const demo = sh(`git log --all -p --format="commit %h" -S"motdepasse" | grep -nE "^commit|motdepasse"`);
say("", "## Le mot de passe de démo du TP 1", "",
  "Le seed du TP 1 contenait en dur le mot de passe de démo de tous les comptes (« motdepasse ») :", "",
  ...(demo ? demo.split("\n").map((l) => `    ${l.slice(0, 160)}`) : ["    (absent)"]), "",
  "Il est dans l'historique : le supprimer du fichier ne suffit pas, il faut le CHANGER. C'est fait :",
  "le seed lit désormais DEMO_PASSWORD dans .env (valeur aléatoire générée par `npm run setup`), et",
  "« motdepasse » n'ouvre plus aucun compte. Le hash d'un compte n'est valable que pour le mot de passe en .env :");
say(`    connexion avec « motdepasse » sur ${emailA} → ${(await api.login(emailA, "motdepasse")).status}`);
save("etape09-aucun-secret.txt");

/* =============== Étape 10 =============== */
header("Étape 10 — Un jeton partenaire en lecture seule (cas 4)", [
  "Vous pouvez émettre un jeton limité à la lecture des commandes d'un restaurant",
  "Avec ce jeton, lire les commandes de ce restaurant : 200",
  "Avec ce jeton, créer ou payer une commande : 403",
  "Avec ce jeton, lire les commandes d'un autre restaurant : 403",
]);
const issued = await call("L'admin émet un jeton pour StatResto, restaurant 3", "POST", "/admin/partner-tokens", { token: admin, body: { partnerName: "StatResto", restaurantId: 3 } });
const partner = issued.json.accessToken;
say("", "Ce que dit le jeton (décodé) :", JSON.stringify(decode(partner), null, 2),
  "Le jeton ne porte que l'identifiant de l'accord (jti). Rôle, scope et restaurant sont relus en base à chaque appel.");
await call("Lire les commandes du restaurant 3", "GET", "/restaurants/3/orders?limit=3", { token: partner });
await call("Lire les commandes du restaurant 4", "GET", "/restaurants/4/orders", { token: partner });
await call("Créer une commande", "POST", "/restaurants/3/orders", { token: partner, body: { items: [{ menuItemId: dish.id, quantity: 1 }] } });
const pend = api.db.prepare("SELECT id FROM orders WHERE restaurant_id = 3 AND status = 'pending' LIMIT 1").get() as { id: number };
await call("Payer une commande du restaurant 3", "POST", `/orders/${pend.id}/payments`, { token: partner, headers: { "Idempotency-Key": randomUUID() } });
await call("L'admin révoque CE partenaire", "DELETE", `/admin/partner-tokens/${issued.json.id}`, { token: admin });
await call("Le même jeton après révocation", "GET", "/restaurants/3/orders", { token: partner });
save("etape10-jeton-partenaire.txt");

/* =============== Étape 12 (bonus) =============== */
header("Étape 12 (bonus) — L'écran d'autorisation", [
  "Une page « Cette application souhaite lire vos commandes : Refuser / Autoriser »",
  "Autoriser produit un jeton limité pour ce client",
  "Une route permet au client de révoquer l'accès : le jeton est ensuite refusé",
]);
const params = new URLSearchParams({ response_type: "code", client_id: "statresto", redirect_uri: "http://localhost:4000/callback", scope: "orders:read", state: "a1b2c3" });
const page = await call("1. StatResto envoie le client sur la page d'autorisation", "GET", `/oauth/authorize?${params}`);
writeFileSync(`${OUT}/etape12-ecran-autorisation.html`, page.text);
say("", `(page complète : ${OUT}/etape12-ecran-autorisation.html — à ouvrir dans un navigateur)`);
await call("Adresse de retour pirate : refusée, pas de redirection", "GET", `/oauth/authorize?${new URLSearchParams({ ...Object.fromEntries(params), redirect_uri: "https://pirate.example/vol" })}`);
const form = (decision: string) => ({
  rawBody: new URLSearchParams({ client_id: "statresto", redirect_uri: "http://localhost:4000/callback", scope: "orders:read", state: "a1b2c3", email, password, decision }).toString(),
  headers: { "Content-Type": "application/x-www-form-urlencoded" },
});
await call("2a. Le client clique « Refuser »", "POST", "/oauth/authorize", form("deny"));
const allowed = await call("2b. Le client clique « Autoriser »", "POST", "/oauth/authorize", form("allow"));
const code = new URL(allowed.headers.location!).searchParams.get("code")!;
const exchange = (secret: string) => ({ body: { grant_type: "authorization_code", code, client_id: "statresto", client_secret: secret, redirect_uri: "http://localhost:4000/callback" } });
const shownExchange = exchange("<secret StatResto>").body;
await call("3a. Échange du code avec un faux secret", "POST", "/oauth/token", exchange("faux-secret"));
const realTok = await call("3b. StatResto échange le code contre un jeton (avec son secret)", "POST", "/oauth/token",
  exchange(TEST_SECRETS.OAUTH_CLIENT_SECRET), shownExchange);
say("", "Jeton reçu, décodé :", JSON.stringify(decode(realTok.json.access_token), null, 2));
const oauthToken = realTok.json.access_token;
await call("Zoé passe une commande", "POST", "/restaurants/3/orders", { token: zoeToken, body: { items: [{ menuItemId: dish.id, quantity: 1 }] } });
await call("4. StatResto lit les commandes de Zoé", "GET", "/orders", { token: oauthToken });
await call("   StatResto essaie de commander pour elle", "POST", "/restaurants/3/orders", { token: oauthToken, body: { items: [{ menuItemId: dish.id, quantity: 1 }] } });
const grants = await call("5. Zoé consulte ses accords", "GET", "/me/grants", { token: zoeToken });
await call("   Zoé révoque l'accord", "DELETE", `/me/grants/${grants.json.data[0].id}`, { token: zoeToken });
await call("   Le jeton de StatResto après révocation", "GET", "/orders", { token: oauthToken });
await call("   Le même code rejoué", "POST", "/oauth/token", exchange(TEST_SECRETS.OAUTH_CLIENT_SECRET), shownExchange);
save("etape12-ecran-autorisation.txt");

await api.close();
process.exit(0);
