import type { Request, Response } from "express";
import { db } from "./db.js";
import { ApiError, notFound, badRequest, validationError, conflict } from "./errors.js";
import { parseId, isPositiveInt } from "./validation.js";
import { idempotent } from "./idempotency.js";
import {
  toOrderSummary, toOrderDetail, toUserProfile, toPartnerOrder, USER_PUBLIC_COLUMNS,
  type OrderRow, type OrderItemRow, type UserPublicRow,
} from "./dto.js";
import { secureRouter, currentUser } from "./auth/guard.js";
import type { Principal } from "./auth/tokens.js";

// Bloc 2 : chaque route déclare les rôles qui y ont droit (refus par défaut, voir auth/guard.ts)
const routes = secureRouter();
export const router = routes.router;

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const MAX_QUANTITY = 50;

/**
 * Bloc 2, étape 4 : quelles commandes l'appelant a le droit de voir.
 * L'identité vient du jeton VÉRIFIÉ, jamais de l'URL ni du corps (cas 1).
 * Fragments SQL fixes, écrits ici : seules les valeurs passent en paramètres.
 */
export function orderScope(auth: Principal): { where: string; params: number[] } {
  if (auth.kind === "grant") {
    return auth.restaurantId !== null
      ? { where: "restaurant_id = ?", params: [auth.restaurantId] } // étape 10 : un restaurant
      : { where: "user_id = ?", params: [auth.userId!] };           // étape 12 : un client, avec son accord
  }
  if (auth.role === "admin") return { where: "1 = 1", params: [] };
  if (auth.role === "courier") return { where: "courier_id = ?", params: [auth.courierId ?? -1] };
  return { where: "user_id = ?", params: [auth.userId] };
}

// Un partenaire ne reçoit pas l'identifiant du client (minimisation)
const orderDto = (auth: Principal) => (auth.kind === "grant" ? toPartnerOrder : toOrderSummary);

/* ---------- 1. Lister les commandes : GET /v1/orders ---------- */
// Client : les siennes. Livreur : celles qu'il livre. Admin : toutes. Partenaire : celles de son accord.
routes.get("/orders", ["client", "courier", "admin", "partner"], (req, res) => {
  listOrders(req, res, orderScope(req.auth!), orderDto(req.auth!));
});

/** Liste paginée par curseur, limitée à un périmètre (réutilisée par /admin/orders et /restaurants/:id/orders). */
export function listOrders(req: Request, res: Response, scope: { where: string; params: number[] },
  dto: (o: OrderRow) => unknown) {
  // limit : 20 par défaut, plafonné à 100 quoi que demande le client
  let limit = DEFAULT_LIMIT;
  if (req.query.limit !== undefined) {
    const raw = String(req.query.limit);
    if (!/^\d+$/.test(raw) || Number(raw) < 1) {
      throw badRequest(`« limit » doit être un entier positif (reçu : « ${raw} »).`);
    }
    limit = Math.min(Number(raw), MAX_LIMIT);
  }

  // cursor : identifiant opaque de la dernière commande déjà lue
  let afterId = 0;
  if (req.query.cursor !== undefined) {
    const decoded = Buffer.from(String(req.query.cursor), "base64url").toString();
    if (!/^\d+$/.test(decoded)) throw badRequest("« cursor » est invalide. Utilisez la valeur nextCursor reçue.");
    afterId = Number(decoded);
  }

  // La base ne lit que la page demandée (+1 ligne pour savoir s'il y a une suite)
  const rows = db
    .prepare(`SELECT * FROM orders WHERE id > ? AND ${scope.where} ORDER BY id LIMIT ?`)
    .all(afterId, ...scope.params, limit + 1) as OrderRow[];

  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const nextCursor = hasMore
    ? Buffer.from(String(page[page.length - 1].id)).toString("base64url")
    : null;

  res.json({ data: page.map(dto), limit, nextCursor });
}

/* ---------- 2. Consulter une commande : GET /v1/orders/:id ---------- */
// Commande d'un autre : 404, exactement comme une commande qui n'existe pas (voir DECISIONS.md)
routes.get("/orders/:id", ["client", "courier", "admin", "partner"], (req, res) => {
  const id = parseId(String(req.params.id));
  const scope = orderScope(req.auth!);
  const order = db.prepare(`SELECT * FROM orders WHERE id = ? AND ${scope.where}`).get(id, ...scope.params) as OrderRow | undefined;
  if (!order) throw notFound("La commande", id);

  const items = db.prepare(`
    SELECT oi.menu_item_id, m.name, oi.quantity, oi.unit_price_cents
    FROM order_items oi JOIN menu_items m ON m.id = oi.menu_item_id
    WHERE oi.order_id = ?`).all(id) as OrderItemRow[];

  if (req.auth!.kind === "grant") {
    res.json({ ...toPartnerOrder(order), items: toOrderDetail(order, items).items });
    return;
  }
  res.json(toOrderDetail(order, items));
});

/* ---------- 3. Créer une commande : POST /v1/restaurants/:restaurantId/orders ---------- */
// Seul un client commande, et toujours pour lui-même : l'acheteur est l'utilisateur du jeton.
// Liste blanche : seuls items et promoCode sont lus. totalCents, prix, userId, status… envoyés sont ignorés.
routes.post("/restaurants/:restaurantId/orders", ["client"], (req, res) => {
  const me = currentUser(req);
  const restaurantId = parseId(String(req.params.restaurantId), "restaurantId");
  const body = req.body;
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw badRequest("Le corps doit être un objet JSON (Content-Type: application/json).");
  }

  // Validation de forme : on collecte toutes les erreurs d'un coup
  const errors: { field: string; message: string }[] = [];

  if (!Array.isArray(body.items)) {
    errors.push({ field: "items", message: "Tableau obligatoire." });
  } else if (body.items.length === 0) {
    errors.push({ field: "items", message: "Le panier est vide : ajoutez au moins un plat." });
  } else {
    const seen = new Set<number>();
    body.items.forEach((it: any, i: number) => {
      if (!isPositiveInt(it?.menuItemId)) {
        errors.push({ field: `items[${i}].menuItemId`, message: "Entier positif obligatoire." });
      } else if (seen.has(it.menuItemId)) {
        errors.push({ field: `items[${i}].menuItemId`, message: "Plat en double : regroupez les quantités." });
      } else {
        seen.add(it.menuItemId);
      }
      if (!isPositiveInt(it?.quantity) || it.quantity > MAX_QUANTITY) {
        errors.push({ field: `items[${i}].quantity`, message: `Entier entre 1 et ${MAX_QUANTITY}.` });
      }
    });
  }
  // promoCode : facultatif (étape 7). Absent ou null = commande exactement comme avant
  const hasPromo = body.promoCode !== undefined && body.promoCode !== null;
  if (hasPromo && (typeof body.promoCode !== "string" || !/^[A-Za-z0-9]{1,32}$/.test(body.promoCode.trim()))) {
    errors.push({ field: "promoCode", message: "Code promo : 1 à 32 lettres ou chiffres." });
  }
  if (errors.length) throw validationError(errors);

  // Validation métier
  const restaurant = db.prepare("SELECT id FROM restaurants WHERE id = ?").get(restaurantId);
  if (!restaurant) throw notFound("Le restaurant", restaurantId);

  const priceOf = db.prepare("SELECT price_cents FROM menu_items WHERE id = ? AND restaurant_id = ?");
  const lines = body.items.map((it: { menuItemId: number; quantity: number }, i: number) => {
    const m = priceOf.get(it.menuItemId, restaurantId) as { price_cents: number } | undefined;
    if (!m) errors.push({ field: `items[${i}].menuItemId`, message: `Le plat ${it.menuItemId} n'est pas au menu de ce restaurant.` });
    return { ...it, unitPriceCents: m?.price_cents ?? 0 };
  });
  if (errors.length) throw validationError(errors);

  // Le prix est calculé par le serveur, jamais fourni par le client
  const subtotalCents = lines.reduce((s: number, l: any) => s + l.unitPriceCents * l.quantity, 0);
  const createdAt = new Date().toISOString();

  // Code promo : vérifié et appliqué une seule fois, ici. La remise est enregistrée avec la
  // commande, et le paiement débite total_cents tel quel (pas de 2e remise, cas 9).
  let promoCode: string | null = null;
  let discountCents = 0;
  if (hasPromo) {
    promoCode = body.promoCode.trim().toUpperCase();
    const promo = db.prepare("SELECT * FROM promo_codes WHERE code = ?").get(promoCode) as
      { code: string; kind: "percent" | "fixed"; value: number; expires_at: string | null } | undefined;
    if (!promo) {
      throw validationError([{ field: "promoCode", message: `Le code promo « ${promoCode} » n'existe pas.` }]);
    }
    if (promo.expires_at !== null && promo.expires_at < createdAt) {
      throw validationError([{ field: "promoCode", message: `Le code promo « ${promoCode} » a expiré le ${promo.expires_at.slice(0, 10)}.` }]);
    }
    discountCents = promo.kind === "percent"
      ? Math.floor((subtotalCents * promo.value) / 100) // centimes entiers, arrondi en faveur de Miamzy
      : Math.min(promo.value, subtotalCents);           // le total ne descend jamais sous 0
  }
  const totalCents = subtotalCents - discountCents;

  const orderId = db.transaction(() => {
    const { lastInsertRowid } = db.prepare(
      "INSERT INTO orders (user_id, restaurant_id, status, total_cents, discount_cents, promo_code, created_at) VALUES (?, ?, 'pending', ?, ?, ?, ?)",
    ).run(me.userId, restaurantId, totalCents, discountCents, promoCode, createdAt);
    const insertItem = db.prepare(
      "INSERT INTO order_items (order_id, menu_item_id, quantity, unit_price_cents) VALUES (?, ?, ?, ?)",
    );
    for (const l of lines) insertItem.run(lastInsertRowid, l.menuItemId, l.quantity, l.unitPriceCents);
    return Number(lastInsertRowid);
  })();

  const order = db.prepare("SELECT * FROM orders WHERE id = ?").get(orderId) as OrderRow;
  const items = db.prepare(`
    SELECT oi.menu_item_id, m.name, oi.quantity, oi.unit_price_cents
    FROM order_items oi JOIN menu_items m ON m.id = oi.menu_item_id
    WHERE oi.order_id = ?`).all(orderId) as OrderItemRow[];

  res.status(201).location(`/v1/orders/${orderId}`).json(toOrderDetail(order, items));
});

/* ---------- 4. Payer une commande : POST /v1/orders/:id/payments ---------- */
// Idempotency-Key obligatoire : un paiement renvoyé avec la même clé n'est débité qu'une fois
// Bloc 2 : seul le client propriétaire paie. Commande d'un autre : 404, rien n'est débité.
routes.post("/orders/:id/payments", ["client"], idempotent, (req, res) => {
  const me = currentUser(req);
  const id = parseId(String(req.params.id));
  const order = db.prepare("SELECT * FROM orders WHERE id = ? AND user_id = ?").get(id, me.userId) as OrderRow | undefined;
  if (!order) throw notFound("La commande", id);
  if (order.status === "paid") {
    throw conflict("order-already-paid", "Commande déjà payée",
      `La commande ${id} est déjà payée. Aucun nouveau débit n'a été effectué.`);
  }

  // Ordre sûr (cas 4) : on enregistre en pending, on débite, puis on passe à succeeded/failed
  const createdAt = new Date().toISOString();
  const { lastInsertRowid } = db.prepare(
    "INSERT INTO payments (order_id, amount_cents, status, created_at) VALUES (?, ?, 'pending', ?)",
  ).run(id, order.total_cents, createdAt);

  const debitOk = fakeBankDebit(order.total_cents);

  db.transaction(() => {
    db.prepare("UPDATE payments SET status = ? WHERE id = ?").run(debitOk ? "succeeded" : "failed", lastInsertRowid);
    // Payée : la commande part chez le livreur le moins chargé
    if (debitOk) db.prepare(`UPDATE orders SET status = 'paid', courier_id = (
      SELECT c.id FROM couriers c LEFT JOIN orders o ON o.courier_id = c.id AND o.status = 'paid'
      GROUP BY c.id ORDER BY COUNT(o.id), c.id LIMIT 1) WHERE id = ?`).run(id);
  })();

  if (!debitOk) {
    throw new ApiError(402, "payment-declined", "Paiement refusé",
      "La banque a refusé le débit. Vérifiez votre moyen de paiement puis réessayez.");
  }

  res.status(201).location(`/v1/orders/${id}/payments/${lastInsertRowid}`).json({
    id: Number(lastInsertRowid),
    orderId: id,
    amountCents: order.total_cents,
    status: "succeeded",
    createdAt,
  });
});

// Banque simulée : toujours d'accord (un vrai prestataire viendrait ici)
function fakeBankDebit(_amountCents: number): boolean {
  return true;
}

/* ---------- Bloc 2 : changer le statut : PATCH /v1/orders/:id ---------- */
// Le livreur marque « livrée » une commande qu'il livre. Un client ne peut pas (403).
export const ORDER_STATUSES: readonly string[] = ["pending", "paid", "delivered"];
const TRANSITIONS: Record<string, readonly string[]> = { paid: ["delivered"] }; // pending → paid : seulement par le paiement

routes.patch("/orders/:id", ["courier", "admin"], (req, res) => {
  const id = parseId(String(req.params.id));
  const body = req.body;
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw badRequest("Le corps doit être un objet JSON : { \"status\": \"delivered\" }.");
  }
  // Seul « status » est lu : totalCents, userId, courierId… envoyés sont ignorés
  if (!ORDER_STATUSES.includes(body.status)) {
    throw validationError([{ field: "status", message: `Statut inconnu. Valeurs permises : ${ORDER_STATUSES.join(", ")}.` }]);
  }
  const scope = orderScope(req.auth!);
  const order = db.prepare(`SELECT * FROM orders WHERE id = ? AND ${scope.where}`).get(id, ...scope.params) as OrderRow | undefined;
  if (!order) throw notFound("La commande", id);
  if (!(TRANSITIONS[order.status] ?? []).includes(body.status)) {
    throw conflict("invalid-transition", "Changement de statut impossible",
      `La commande ${id} est « ${order.status} » : elle ne peut pas passer à « ${body.status} ». Seul paid → delivered est permis.`);
  }
  db.prepare("UPDATE orders SET status = ? WHERE id = ?").run(body.status, id);
  res.json(toOrderSummary(db.prepare("SELECT * FROM orders WHERE id = ?").get(id) as OrderRow));
});

/* ---------- 5. Profil d'un utilisateur : GET /v1/users/:id ---------- */
// Bloc 2 : son propre profil, ou n'importe lequel pour l'admin. Profil d'un autre : 404, comme un id inexistant.
routes.get("/users/:id", ["client", "courier", "admin"], (req, res) => {
  const me = currentUser(req);
  const id = parseId(String(req.params.id));
  if (id !== me.userId && me.role !== "admin") throw notFound("L'utilisateur", id);
  // Deux barrières : la requête ne lit que les colonnes publiques, et le DTO liste ce qui sort
  const user = db.prepare(`SELECT ${USER_PUBLIC_COLUMNS} FROM users WHERE id = ?`).get(id) as UserPublicRow | undefined;
  if (!user) throw notFound("L'utilisateur", id);
  res.json(toUserProfile(user));
});
