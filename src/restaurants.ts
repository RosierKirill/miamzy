import { Router } from "express";
import { db } from "./db.js";
import { ApiError, badRequest, notFound } from "./errors.js";
import { parseId } from "./validation.js";
import { secureRouter } from "./auth/guard.js";
import { listOrders } from "./routes.js";
import { toOrderSummary, toPartnerOrder } from "./dto.js";

/* ---------- Bloc 2, étape 8 : rechercher un restaurant : GET /v1/restaurants?q=piz ---------- */
// Publique, comme la recherche d'un catalogue (cas 7) : tout le monde peut chercher un restaurant.
export const publicRestaurantRouter = Router();

const MAX_RESULTS = 50;

publicRestaurantRouter.get("/restaurants", (req, res) => {
  const q = req.query.q === undefined ? "" : req.query.q;
  if (typeof q !== "string" || q.length > 100) {
    throw badRequest("« q » doit être un texte de 100 caractères au plus.");
  }
  // Le texte reçu reste une DONNÉE : il part en paramètre (?), jamais collé dans la requête.
  // % et _ sont échappés : « 100% » cherche le texte « 100% », pas « 100 suivi de n'importe quoi ».
  const pattern = `%${q.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const rows = db.prepare("SELECT id, name, city FROM restaurants WHERE name LIKE ? ESCAPE '\\' ORDER BY name, id LIMIT ?")
    .all(pattern, MAX_RESULTS) as { id: number; name: string; city: string }[];
  res.json({ data: rows.map((r) => ({ id: r.id, name: r.name, city: r.city })), limit: MAX_RESULTS });
});

/* ---------- Bloc 2, étape 10 : commandes d'un restaurant : GET /v1/restaurants/:id/orders ---------- */
// Pour le partenaire StatResto (jeton limité à UN restaurant, en lecture seule) et pour l'admin.
const routes = secureRouter();
export const restaurantRouter = routes.router;

routes.get("/restaurants/:restaurantId/orders", ["admin", "partner"], (req, res) => {
  const restaurantId = parseId(String(req.params.restaurantId), "restaurantId");
  const auth = req.auth!;
  if (auth.kind === "grant" && auth.restaurantId !== restaurantId) {
    // Les restaurants sont publics (la recherche les liste) : dire « interdit » ne révèle rien
    throw new ApiError(403, "forbidden", "Action interdite",
      "Ce jeton partenaire ne donne pas accès aux commandes de ce restaurant.");
  }
  if (!db.prepare("SELECT 1 FROM restaurants WHERE id = ?").get(restaurantId)) throw notFound("Le restaurant", restaurantId);
  listOrders(req, res, { where: "restaurant_id = ?", params: [restaurantId] },
    auth.kind === "grant" ? toPartnerOrder : toOrderSummary);
});
