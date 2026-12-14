import { Router, type Request } from "express";
import { db } from "../db.js";
import { ApiError, badRequest, validationError, conflict } from "../errors.js";
import { hashPassword, verifyPassword, DUMMY_HASH } from "./password.js";
import { signUserToken, type UserRole } from "./tokens.js";
import { assertNotLocked, recordFailure, recordSuccess } from "./loginLimiter.js";
import { secureRouter, currentUser } from "./guard.js";
import { toAccount, ACCOUNT_COLUMNS, type AccountRow } from "../dto.js";

/** Routes publiques : les seules de /v1 accessibles sans jeton (avec la recherche de restaurants). */
export const publicAuthRouter = Router();

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/i;
const PHONE = /^[0-9 +().-]{6,20}$/;
const NAME = /^[\p{L}' -]{1,50}$/u;
const MIN_PASSWORD = 12;
const MAX_PASSWORD = 128;

type Errors = { field: string; message: string }[];
const normEmail = (v: string) => v.trim().toLowerCase();

function asObject(body: unknown): Record<string, unknown> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw badRequest("Le corps doit être un objet JSON (Content-Type: application/json).");
  }
  return body as Record<string, unknown>;
}

function checkProfileFields(b: Record<string, unknown>, errors: Errors, requiredFields: boolean) {
  const rules: [string, RegExp, string][] = [
    ["firstName", NAME, "1 à 50 lettres, espaces, apostrophes ou tirets."],
    ["lastName", NAME, "1 à 50 lettres, espaces, apostrophes ou tirets."],
    ["phone", PHONE, "6 à 20 chiffres, espaces, +, points, tirets ou parenthèses."],
  ];
  for (const [field, re, message] of rules) {
    if (b[field] === undefined && !requiredFields) continue;
    if (typeof b[field] !== "string" || !re.test((b[field] as string).trim())) errors.push({ field, message });
  }
}

/* ---------- Inscription : POST /v1/auth/register ---------- */
// Liste blanche : on lit 5 champs nommés. « role », « id », « isAdmin »… sont ignorés : le rôle est TOUJOURS client.
publicAuthRouter.post("/auth/register", async (req, res) => {
  const b = asObject(req.body);
  const errors: Errors = [];
  if (typeof b.email !== "string" || !EMAIL.test(b.email.trim())) errors.push({ field: "email", message: "Adresse e-mail valide obligatoire." });
  if (typeof b.password !== "string" || b.password.length < MIN_PASSWORD || b.password.length > MAX_PASSWORD) {
    errors.push({ field: "password", message: `Mot de passe de ${MIN_PASSWORD} à ${MAX_PASSWORD} caractères.` });
  }
  checkProfileFields(b, errors, true);
  if (errors.length) throw validationError(errors);

  const email = normEmail(b.email as string);
  if (db.prepare("SELECT 1 FROM users WHERE email = ?").get(email)) {
    throw conflict("email-taken", "Adresse déjà utilisée",
      "Un compte existe déjà avec cette adresse. Connectez-vous, ou utilisez « mot de passe oublié ».");
  }

  const role: UserRole = "client"; // jamais lu dans la requête
  const passwordHash = await hashPassword(b.password as string);
  const { lastInsertRowid } = db.prepare(
    "INSERT INTO users (first_name, last_name, email, phone, password_hash, created_at, role) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run((b.firstName as string).trim(), (b.lastName as string).trim(), email, (b.phone as string).trim(),
    passwordHash, new Date().toISOString(), role);

  const account = db.prepare(`SELECT ${ACCOUNT_COLUMNS} FROM users WHERE id = ?`).get(lastInsertRowid) as AccountRow;
  res.status(201).location("/v1/me").json(toAccount(account));
});

/* ---------- Connexion : POST /v1/auth/login ---------- */
const clientIp = (req: Request) => req.ip ?? req.socket.remoteAddress ?? "inconnu";

publicAuthRouter.post("/auth/login", async (req, res) => {
  const b = asObject(req.body);
  if (typeof b.email !== "string" || typeof b.password !== "string" || b.password.length > MAX_PASSWORD) {
    throw validationError([{ field: "email", message: "« email » et « password » sont obligatoires." }]);
  }
  const email = normEmail(b.email);
  const ip = clientIp(req);

  // Le blocage passe AVANT la vérification : pendant le blocage, même le bon mot de passe est refusé
  assertNotLocked(email, ip, (k, v) => res.set(k, v));

  const user = db.prepare("SELECT id, role, courier_id, password_hash FROM users WHERE email = ?").get(email) as
    { id: number; role: UserRole; courier_id: number | null; password_hash: string } | undefined;
  // Même calcul, même durée, même réponse que le compte existe ou non
  const ok = (await verifyPassword(b.password, user?.password_hash ?? await DUMMY_HASH)) && user !== undefined;
  if (!ok) {
    recordFailure(email, ip);
    res.set("WWW-Authenticate", `Bearer realm="miamzy"`);
    throw new ApiError(401, "invalid-credentials", "Identifiants incorrects", "E-mail ou mot de passe incorrect.");
  }

  recordSuccess(email);
  res.set("Cache-Control", "no-store");
  res.json(await signUserToken(user));
});

/* ---------- Mon compte : GET / PATCH /v1/me ---------- */
export const accountRoutes = secureRouter();

accountRoutes.get("/me", ["client", "courier", "admin"], (req, res) => {
  const me = currentUser(req);
  const account = db.prepare(`SELECT ${ACCOUNT_COLUMNS} FROM users WHERE id = ?`).get(me.userId) as AccountRow | undefined;
  if (!account) throw new ApiError(401, "invalid-token", "Authentification requise", "Ce compte n'existe plus. Reconnectez-vous.");
  res.json(toAccount(account));
});

// Étape 7 : seuls prénom, nom et téléphone se modifient ici. role, email, id, password… sont ignorés.
const EDITABLE = { firstName: "first_name", lastName: "last_name", phone: "phone" } as const;

accountRoutes.patch("/me", ["client", "courier", "admin"], (req, res) => {
  const me = currentUser(req);
  const b = asObject(req.body);
  const fields = (Object.keys(EDITABLE) as (keyof typeof EDITABLE)[]).filter((k) => b[k] !== undefined);
  if (fields.length === 0) {
    throw validationError([{ field: "body", message: "Aucun champ modifiable. Champs acceptés : firstName, lastName, phone." }]);
  }
  const errors: Errors = [];
  checkProfileFields(Object.fromEntries(fields.map((k) => [k, b[k]])), errors, false);
  if (errors.length) throw validationError(errors);

  // Noms de colonnes tirés de la liste blanche EDITABLE, valeurs en paramètres : rien du client n'entre dans le SQL
  const set = fields.map((k) => `${EDITABLE[k]} = ?`).join(", ");
  db.prepare(`UPDATE users SET ${set} WHERE id = ?`).run(...fields.map((k) => (b[k] as string).trim()), me.userId);

  const account = db.prepare(`SELECT ${ACCOUNT_COLUMNS} FROM users WHERE id = ?`).get(me.userId) as AccountRow;
  res.json(toAccount(account));
});
