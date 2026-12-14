import { randomUUID } from "node:crypto";
import { db } from "./db.js";
import { badRequest, notFound, validationError } from "./errors.js";
import { isPositiveInt } from "./validation.js";
import { secureRouter } from "./auth/guard.js";
import { signGrantToken } from "./auth/tokens.js";
import { listOrders } from "./routes.js";
import { toOrderSummary } from "./dto.js";
import { config } from "./config.js";

/** Bloc 2, étapes 5 et 10 : routes réservées à l'administrateur. Client : 403. Sans jeton : 401. */
const routes = secureRouter();
export const adminRouter = routes.router;

/* ---------- Toutes les commandes de tous les clients : GET /v1/admin/orders ---------- */
routes.get("/admin/orders", ["admin"], (req, res) => {
  listOrders(req, res, { where: "1 = 1", params: [] }, toOrderSummary);
});

type GrantRow = {
  id: string; partner_name: string; restaurant_id: number | null; user_id: number | null;
  scope: string; created_at: string; expires_at: string; revoked_at: string | null; kind: string;
};
const toGrant = (g: GrantRow) => ({
  id: g.id, kind: g.kind, partnerName: g.partner_name, restaurantId: g.restaurant_id, userId: g.user_id,
  scope: g.scope, createdAt: g.created_at, expiresAt: g.expires_at, revokedAt: g.revoked_at,
});

/* ---------- Émettre un jeton partenaire : POST /v1/admin/partner-tokens ---------- */
// Le jeton dit lui-même ce qu'il autorise : rôle « partner », scope « orders:read », UN restaurant.
// Il n'est montré qu'une fois : seul l'id de l'accord est gardé en base.
routes.post("/admin/partner-tokens", ["admin"], async (req, res) => {
  const b = req.body;
  if (typeof b !== "object" || b === null || Array.isArray(b)) throw badRequest("Le corps doit être un objet JSON.");
  const errors: { field: string; message: string }[] = [];
  if (typeof b.partnerName !== "string" || !/^[\p{L}\p{N} '._-]{2,60}$/u.test(b.partnerName.trim())) {
    errors.push({ field: "partnerName", message: "Nom du partenaire : 2 à 60 caractères." });
  }
  if (!isPositiveInt(b.restaurantId)) errors.push({ field: "restaurantId", message: "Entier positif obligatoire." });
  if (errors.length) throw validationError(errors);
  if (!db.prepare("SELECT 1 FROM restaurants WHERE id = ?").get(b.restaurantId)) {
    throw validationError([{ field: "restaurantId", message: `Le restaurant ${b.restaurantId} n'existe pas.` }]);
  }

  const id = randomUUID();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + config.grantTtlSeconds * 1000);
  db.prepare(`INSERT INTO grants (id, kind, partner_name, restaurant_id, scope, created_at, expires_at)
    VALUES (?, 'partner', ?, ?, 'orders:read', ?, ?)`).run(id, b.partnerName.trim(), b.restaurantId, now.toISOString(), expiresAt.toISOString());

  const grant = db.prepare("SELECT * FROM grants WHERE id = ?").get(id) as GrantRow;
  res.status(201).location(`/v1/admin/partner-tokens/${id}`).set("Cache-Control", "no-store")
    .json({ ...toGrant(grant), accessToken: await signGrantToken(id, "orders:read", expiresAt), tokenType: "Bearer" });
});

/* ---------- Lister les accès partenaires : GET /v1/admin/partner-tokens ---------- */
routes.get("/admin/partner-tokens", ["admin"], (_req, res) => {
  const rows = db.prepare("SELECT * FROM grants ORDER BY created_at DESC LIMIT 100").all() as GrantRow[];
  res.json({ data: rows.map(toGrant) });
});

/* ---------- Révoquer un accès : DELETE /v1/admin/partner-tokens/:id ---------- */
// Coupe CE partenaire immédiatement, sans changer la clé de signature ni toucher aux autres
routes.delete("/admin/partner-tokens/:id", ["admin"], (req, res) => {
  const id = String(req.params.id);
  const done = db.prepare("UPDATE grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
    .run(new Date().toISOString(), id).changes;
  if (!done && !db.prepare("SELECT 1 FROM grants WHERE id = ?").get(id)) throw notFound("L'accès", id);
  res.status(204).end();
});
