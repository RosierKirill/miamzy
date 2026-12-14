import type { Request, Response, NextFunction } from "express";
import { db } from "./db.js";
import { ApiError, notFound, badRequest, validationError } from "./errors.js";
import { parseId } from "./validation.js";
import { rateLimit } from "./rateLimit.js";
import { secureRouter, currentUser } from "./auth/guard.js";

/**
 * Étape 9 (bonus) : la position du livreur.
 *
 * Ressource : /v1/couriers/{id}/location, UNE position courante par livreur.
 * - PUT : le téléphone REMPLACE la position (201 la première fois, 200 ensuite). Idempotent :
 *   un envoi répété après une coupure réseau ne crée rien de plus.
 * - GET : le client lit la dernière position connue.
 * On ne garde que la dernière position : l'historique (une ligne toutes les 5 s, environ 5 700 par
 * livreur et par jour) ne sert à aucun écran, et c'est une donnée personnelle de localisation.
 */
const routes = secureRouter();
export const courierRouter = routes.router;

// Bloc 2 : un livreur n'envoie que SA position. L'id du livreur est dans le jeton signé (claim « cid ») :
// la vérification ne touche pas la base, et passe AVANT le compteur (un livreur ne peut pas vider le seau d'un autre).
function ownLocationOnly(req: Request, _res: Response, next: NextFunction) {
  const me = currentUser(req);
  if (me.courierId === null || String(me.courierId) !== String(req.params.id)) {
    throw new ApiError(403, "forbidden", "Action interdite", "Un livreur ne peut envoyer que sa propre position.");
  }
  next();
}

// Usage normal : 1 position toutes les 5 s (0,2/s). On autorise le double (1 toutes les 2,5 s)
// et une petite rafale de 3 : le téléphone renvoie ses positions en retard après un tunnel.
// Un téléphone qui boucle à 50/s reçoit des 429. Un seau PAR LIVREUR : les autres ne sont pas touchés.
const courierRateLimit = rateLimit({
  capacity: Number(process.env.COURIER_LIMIT_BURST ?? 3),
  refillPerSec: Number(process.env.COURIER_LIMIT_PER_SEC ?? 0.4),
  keyOf: (req) => `courier:${req.params.id}`,
  name: "positions",
});

type LocationRow = { courier_id: number; first_name: string; lat: number; lng: number; updated_at: string };

// DTO en liste blanche : le téléphone du livreur ne sort jamais
const toLocation = (l: LocationRow) => ({
  courierId: l.courier_id,
  firstName: l.first_name,
  lat: l.lat,
  lng: l.lng,
  updatedAt: l.updated_at,
});

const readLocation = (id: number) => db.prepare(`
  SELECT l.courier_id, c.first_name, l.lat, l.lng, l.updated_at
  FROM courier_locations l JOIN couriers c ON c.id = l.courier_id
  WHERE l.courier_id = ?`).get(id) as LocationRow | undefined;

const isCoordinate = (v: unknown, max: number): v is number =>
  typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= max;

/* ---------- Le livreur envoie sa position : PUT /v1/couriers/:id/location ---------- */
// Le compteur du livreur passe avant tout accès à la base
routes.put("/couriers/:id/location", ["courier"], ownLocationOnly, courierRateLimit, (req, res) => {
  const id = parseId(String(req.params.id));
  const body = req.body;
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw badRequest("Le corps doit être un objet JSON : { \"lat\": 45.76, \"lng\": 4.83 }.");
  }
  const errors: { field: string; message: string }[] = [];
  if (!isCoordinate(body.lat, 90)) errors.push({ field: "lat", message: "Latitude obligatoire, nombre entre -90 et 90." });
  if (!isCoordinate(body.lng, 180)) errors.push({ field: "lng", message: "Longitude obligatoire, nombre entre -180 et 180." });
  if (errors.length) throw validationError(errors);

  const courier = db.prepare("SELECT id FROM couriers WHERE id = ?").get(id);
  if (!courier) throw notFound("Le livreur", id);

  const existed = db.prepare("SELECT 1 FROM courier_locations WHERE courier_id = ?").get(id) !== undefined;
  // 6 décimales = environ 11 cm : bien assez pour une livraison
  const round = (x: number) => Math.round(x * 1e6) / 1e6;
  db.prepare(`
    INSERT INTO courier_locations (courier_id, lat, lng, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(courier_id) DO UPDATE SET lat = excluded.lat, lng = excluded.lng, updated_at = excluded.updated_at`,
  ).run(id, round(body.lat), round(body.lng), new Date().toISOString());

  res.status(existed ? 200 : 201);
  if (!existed) res.location(`/v1/couriers/${id}/location`);
  res.json(toLocation(readLocation(id)!));
});

/* ---------- Le client lit la position : GET /v1/couriers/:id/location ---------- */
// Bloc 2 : une position est une donnée personnelle. La lisent : le livreur lui-même, l'admin, et le
// client dont une commande payée est en cours de livraison par ce livreur. Les autres : 404.
routes.get("/couriers/:id/location", ["client", "courier", "admin"], (req, res) => {
  const me = currentUser(req);
  const id = parseId(String(req.params.id));
  const courier = db.prepare("SELECT id FROM couriers WHERE id = ?").get(id);
  if (!courier) throw notFound("Le livreur", id);
  const allowed = me.role === "admin"
    || (me.role === "courier" && me.courierId === id)
    || (me.role === "client" && db.prepare("SELECT 1 FROM orders WHERE user_id = ? AND courier_id = ? AND status = 'paid'").get(me.userId, id) !== undefined);
  if (!allowed) throw notFound("Le livreur", id);
  const location = readLocation(id);
  if (!location) {
    throw new ApiError(404, "location-unknown", "Position inconnue",
      `Le livreur ${id} n'a encore envoyé aucune position. Réessayez dans quelques secondes.`);
  }
  res.json(toLocation(location));
});
