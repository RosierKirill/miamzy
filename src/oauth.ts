import { Router, type Request, type Response } from "express";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { db } from "./db.js";
import { ApiError, badRequest, notFound } from "./errors.js";
import { config } from "./config.js";
import { verifyPassword, DUMMY_HASH } from "./auth/password.js";
import { assertNotLocked, recordFailure, recordSuccess } from "./auth/loginLimiter.js";
import { signGrantToken } from "./auth/tokens.js";
import { secureRouter, currentUser } from "./auth/guard.js";

/**
 * Bloc 2, étape 12 (bonus) : le client donne lui-même son accord au partenaire (cas 4).
 * Flux « authorization code » d'OAuth 2, réduit à l'essentiel :
 *
 *  1. StatResto envoie le client sur GET /v1/oauth/authorize?client_id=statresto&redirect_uri=…&scope=orders:read&state=…
 *  2. Page « StatResto souhaite lire vos commandes » : le client se connecte et clique Refuser ou Autoriser.
 *  3. Autoriser : un accord est enregistré, et le navigateur repart chez StatResto avec un code à usage unique (60 s).
 *  4. StatResto échange le code contre un jeton (POST /v1/oauth/token, avec son secret) : lecture seule, CE client seulement.
 *  5. Le client voit ses accords (GET /v1/me/grants) et les révoque (DELETE /v1/me/grants/:id) : le jeton est refusé aussitôt.
 */
export const publicOAuthRouter = Router();

type Client = { client_id: string; name: string; redirect_uri: string; secret_hash: string };
const SCOPES: Record<string, string> = { "orders:read": "lire vos commandes (restaurant, montant, date)" };
const CODE_TTL_MS = 60_000;
const sha256 = (v: string) => createHash("sha256").update(v).digest("hex");

const esc = (v: string) => v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Client connu ET adresse de retour identique à celle enregistrée. Sinon : page d'erreur, JAMAIS de redirection. */
function checkClient(clientId: unknown, redirectUri: unknown, scope: unknown): Client {
  const client = typeof clientId === "string"
    ? db.prepare("SELECT * FROM oauth_clients WHERE client_id = ?").get(clientId) as Client | undefined
    : undefined;
  if (!client) throw badRequest("Application partenaire inconnue (client_id).");
  if (redirectUri !== client.redirect_uri) throw badRequest("Adresse de retour (redirect_uri) non enregistrée pour cette application.");
  if (typeof scope !== "string" || !SCOPES[scope]) throw badRequest(`Droit demandé (scope) inconnu. Valeur permise : ${Object.keys(SCOPES).join(", ")}.`);
  return client;
}

function sendPage(res: Response, client: Client, status: number, fields: Record<string, string>, error?: string) {
  // Pas d'affichage dans une iframe (clickjacking) ; le formulaire ne peut être envoyé qu'ici
  res.status(status)
    .set("Content-Security-Policy", `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${new URL(client.redirect_uri).origin}; frame-ancestors 'none'`)
    .set("X-Frame-Options", "DENY")
    .set("Cache-Control", "no-store")
    .type("html")
    .send(`<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Autoriser ${esc(client.name)} — Miamzy</title>
<style>
  body { font-family: system-ui, sans-serif; background: #f6f3ee; color: #222; margin: 0; padding: 16px; }
  main { max-width: 420px; margin: 40px auto; background: #fff; border-radius: 12px; padding: 24px; box-shadow: 0 2px 12px #0001; }
  h1 { font-size: 1.25rem; margin-top: 0; } label { display: block; margin-top: 12px; font-size: .9rem; }
  input { width: 100%; box-sizing: border-box; padding: 8px; margin-top: 4px; border: 1px solid #bbb; border-radius: 6px; }
  .actions { display: flex; gap: 8px; margin-top: 20px; } button { flex: 1; padding: 10px; border-radius: 6px; border: 0; font-size: 1rem; cursor: pointer; }
  .deny { background: #e5e5e5; } .allow { background: #d9480f; color: #fff; } .err { color: #b00020; } small { color: #555; }
</style></head>
<body><main>
  <h1>${esc(client.name)} souhaite ${esc(SCOPES[fields.scope])}</h1>
  <p><small>${esc(client.name)} pourra seulement <strong>lire</strong> vos commandes. Il ne pourra ni commander, ni payer, ni voir votre e-mail ou votre téléphone. Vous pourrez retirer cet accès à tout moment.</small></p>
  ${error ? `<p class="err" role="alert">${esc(error)}</p>` : ""}
  <form method="post" action="/v1/oauth/authorize">
    ${["client_id", "redirect_uri", "scope", "state"].map((k) => `<input type="hidden" name="${k}" value="${esc(fields[k] ?? "")}">`).join("\n    ")}
    <label>E-mail Miamzy <input type="email" name="email" autocomplete="username" value="${esc(fields.email ?? "")}"></label>
    <label>Mot de passe <input type="password" name="password" autocomplete="current-password"></label>
    <div class="actions">
      <button class="deny" type="submit" name="decision" value="deny">Refuser</button>
      <button class="allow" type="submit" name="decision" value="allow">Autoriser</button>
    </div>
  </form>
</main></body></html>`);
}

const str = (v: unknown) => (typeof v === "string" ? v : "");

function redirectBack(res: Response, client: Client, params: Record<string, string>) {
  const url = new URL(client.redirect_uri);
  for (const [k, v] of Object.entries(params)) if (v) url.searchParams.set(k, v);
  res.redirect(302, url.toString());
}

/* ---------- 1-2. L'écran d'autorisation : GET /v1/oauth/authorize ---------- */
publicOAuthRouter.get("/oauth/authorize", (req, res) => {
  const q = req.query;
  if (q.response_type !== "code") throw badRequest("response_type doit valoir « code ».");
  const client = checkClient(q.client_id, q.redirect_uri, q.scope);
  sendPage(res, client, 200, { client_id: client.client_id, redirect_uri: client.redirect_uri, scope: str(q.scope), state: str(q.state) });
});

/* ---------- 3. Refuser ou Autoriser : POST /v1/oauth/authorize ---------- */
publicOAuthRouter.post("/oauth/authorize", async (req: Request, res) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const client = checkClient(b.client_id, b.redirect_uri, b.scope);
  const fields = { client_id: client.client_id, redirect_uri: client.redirect_uri, scope: str(b.scope), state: str(b.state), email: str(b.email) };

  if (b.decision === "deny") return redirectBack(res, client, { error: "access_denied", state: fields.state });
  if (b.decision !== "allow") throw badRequest("decision doit valoir « allow » ou « deny ».");

  // Même protection que /auth/login : blocage après 5 échecs, même message que le compte existe ou non
  const email = fields.email.trim().toLowerCase();
  const ip = req.ip ?? "inconnu";
  try {
    assertNotLocked(email, ip, (k, v) => res.set(k, v));
  } catch (e) {
    if (e instanceof ApiError) return sendPage(res, client, 429, fields, e.detail);
    throw e;
  }
  const user = db.prepare("SELECT id, role, password_hash FROM users WHERE email = ?").get(email) as
    { id: number; role: string; password_hash: string } | undefined;
  const ok = (await verifyPassword(str(b.password), user?.password_hash ?? await DUMMY_HASH)) && user !== undefined;
  if (!ok) {
    recordFailure(email, ip);
    return sendPage(res, client, 401, fields, "E-mail ou mot de passe incorrect.");
  }
  recordSuccess(email);
  if (user.role !== "client") return sendPage(res, client, 403, fields, "Seul un compte client peut partager ses commandes.");

  const grantId = randomUUID();
  const code = randomBytes(32).toString("base64url");
  const now = new Date();
  db.transaction(() => {
    db.prepare(`INSERT INTO grants (id, kind, partner_name, oauth_client_id, user_id, scope, created_at, expires_at)
      VALUES (?, 'oauth', ?, ?, ?, ?, ?, ?)`).run(grantId, client.name, client.client_id, user.id, fields.scope,
      now.toISOString(), new Date(now.getTime() + config.grantTtlSeconds * 1000).toISOString());
    db.prepare("INSERT INTO oauth_codes (code_hash, grant_id, client_id, expires_at) VALUES (?, ?, ?, ?)")
      .run(sha256(code), grantId, client.client_id, new Date(now.getTime() + CODE_TTL_MS).toISOString());
  })();
  console.log(`[oauth] accord ${grantId} : utilisateur ${user.id} → ${client.client_id} (${fields.scope})`);
  redirectBack(res, client, { code, state: fields.state });
});

/* ---------- 4. Le partenaire échange le code : POST /v1/oauth/token ---------- */
publicOAuthRouter.post("/oauth/token", async (req, res) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const fail = (error: string, detail: string, status = 400) => new ApiError(status, "oauth-error", "Échange refusé", detail, { error });
  if (b.grant_type !== "authorization_code") throw fail("unsupported_grant_type", "grant_type doit valoir « authorization_code ».");

  const client = db.prepare("SELECT * FROM oauth_clients WHERE client_id = ?").get(str(b.client_id)) as Client | undefined;
  const given = Buffer.from(sha256(str(b.client_secret)), "hex");
  if (!client || !timingSafeEqual(given, Buffer.from(client.secret_hash, "hex"))) {
    throw fail("invalid_client", "Identifiants de l'application partenaire incorrects.", 401);
  }
  if (b.redirect_uri !== client.redirect_uri) throw fail("invalid_grant", "redirect_uri différente de celle de la demande.");

  const row = db.prepare("SELECT * FROM oauth_codes WHERE code_hash = ?").get(sha256(str(b.code))) as
    { code_hash: string; grant_id: string; client_id: string; expires_at: string; used_at: string | null } | undefined;
  const now = new Date().toISOString();
  if (!row || row.client_id !== client.client_id || row.expires_at < now) throw fail("invalid_grant", "Code inconnu ou expiré.");
  if (row.used_at !== null) {
    // Code rejoué : il a pu être volé. On coupe l'accord par précaution (recommandation OAuth 2)
    db.prepare("UPDATE grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(now, row.grant_id);
    throw fail("invalid_grant", "Code déjà utilisé : l'accès correspondant a été révoqué par sécurité.");
  }
  db.prepare("UPDATE oauth_codes SET used_at = ? WHERE code_hash = ?").run(now, row.code_hash);

  const grant = db.prepare("SELECT scope, expires_at FROM grants WHERE id = ?").get(row.grant_id) as { scope: string; expires_at: string };
  const expiresAt = new Date(grant.expires_at);
  res.set("Cache-Control", "no-store").json({
    access_token: await signGrantToken(row.grant_id, grant.scope, expiresAt),
    token_type: "Bearer",
    expires_in: Math.floor((expiresAt.getTime() - Date.now()) / 1000),
    scope: grant.scope,
  });
});

/* ---------- 5. Mes accords : GET / DELETE /v1/me/grants ---------- */
const routes = secureRouter();
export const grantRouter = routes.router;

routes.get("/me/grants", ["client"], (req, res) => {
  const me = currentUser(req);
  const rows = db.prepare(`SELECT id, partner_name, scope, created_at, expires_at FROM grants
    WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at DESC`).all(me.userId) as
    { id: string; partner_name: string; scope: string; created_at: string; expires_at: string }[];
  res.json({ data: rows.map((g) => ({ id: g.id, partnerName: g.partner_name, scope: g.scope, createdAt: g.created_at, expiresAt: g.expires_at })) });
});

routes.delete("/me/grants/:id", ["client"], (req, res) => {
  const me = currentUser(req);
  const id = String(req.params.id);
  // Un accord d'un autre client : 404, comme un accord inexistant
  const done = db.prepare("UPDATE grants SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL")
    .run(new Date().toISOString(), id, me.userId).changes;
  if (!done) throw notFound("L'accord", id);
  console.log(`[oauth] accord ${id} révoqué par l'utilisateur ${me.userId}`);
  res.status(204).end();
});
