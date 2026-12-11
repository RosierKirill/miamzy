import { Router } from "express";
import { db } from "./db.js";
import { ApiError, notFound, badRequest, validationError, conflict } from "./errors.js";
import { parseId, isPositiveInt } from "./validation.js";
import { idempotent } from "./idempotency.js";
import {
  toOrderSummary, toOrderDetail, toUserProfile, USER_PUBLIC_COLUMNS,
  type OrderRow, type OrderItemRow, type UserPublicRow,
} from "./dto.js";

export const router = Router();

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const MAX_QUANTITY = 50;

/* ---------- 1. Lister les commandes : GET /v1/orders ---------- */
router.get("/orders", (req, res) => {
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
    .prepare("SELECT * FROM orders WHERE id > ? ORDER BY id LIMIT ?")
    .all(afterId, limit + 1) as OrderRow[];

  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const nextCursor = hasMore
    ? Buffer.from(String(page[page.length - 1].id)).toString("base64url")
    : null;

  res.json({ data: page.map(toOrderSummary), limit, nextCursor });
});

/* ---------- 2. Consulter une commande : GET /v1/orders/:id ---------- */
router.get("/orders/:id", (req, res) => {
  const id = parseId(req.params.id);
  const order = db.prepare("SELECT * FROM orders WHERE id = ?").get(id) as OrderRow | undefined;
  if (!order) throw notFound("La commande", id);

  const items = db.prepare(`
    SELECT oi.menu_item_id, m.name, oi.quantity, oi.unit_price_cents
    FROM order_items oi JOIN menu_items m ON m.id = oi.menu_item_id
    WHERE oi.order_id = ?`).all(id) as OrderItemRow[];

  res.json(toOrderDetail(order, items));
});

/* ---------- 3. Créer une commande : POST /v1/restaurants/:restaurantId/orders ---------- */
router.post("/restaurants/:restaurantId/orders", (req, res) => {
  const restaurantId = parseId(req.params.restaurantId, "restaurantId");
  const body = req.body;
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw badRequest("Le corps doit être un objet JSON (Content-Type: application/json).");
  }

  // Validation de forme : on collecte toutes les erreurs d'un coup
  const errors: { field: string; message: string }[] = [];
  if (!isPositiveInt(body.userId)) errors.push({ field: "userId", message: "Entier positif obligatoire." });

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

  const user = db.prepare("SELECT id FROM users WHERE id = ?").get(body.userId);
  if (!user) throw validationError([{ field: "userId", message: `L'utilisateur ${body.userId} n'existe pas.` }]);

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
    ).run(body.userId, restaurantId, totalCents, discountCents, promoCode, createdAt);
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
router.post("/orders/:id/payments", idempotent, (req, res) => {
  const id = parseId(String(req.params.id));
  const order = db.prepare("SELECT * FROM orders WHERE id = ?").get(id) as OrderRow | undefined;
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
    if (debitOk) db.prepare("UPDATE orders SET status = 'paid' WHERE id = ?").run(id);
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

/* ---------- 5. Profil d'un utilisateur : GET /v1/users/:id ---------- */
router.get("/users/:id", (req, res) => {
  const id = parseId(req.params.id);
  // Deux barrières : la requête ne lit que les colonnes publiques, et le DTO liste ce qui sort
  const user = db.prepare(`SELECT ${USER_PUBLIC_COLUMNS} FROM users WHERE id = ?`).get(id) as UserPublicRow | undefined;
  if (!user) throw notFound("L'utilisateur", id);
  res.json(toUserProfile(user));
});
