/**
 * DTO en liste blanche : on déclare ce qui sort, champ par champ.
 * Une colonne ajoutée demain en base ne sortira jamais par accident.
 */

export type OrderRow = {
  id: number; user_id: number; restaurant_id: number;
  status: string; total_cents: number; created_at: string;
  discount_cents: number; promo_code: string | null;
  courier_id: number | null;
};

export type OrderItemRow = {
  menu_item_id: number; name: string; quantity: number; unit_price_cents: number;
};

/**
 * Seules les colonnes publiques de `users` sont lues en base (voir la route du profil).
 * E-mail, téléphone et hash du mot de passe ne sont jamais chargés pour une réponse.
 */
export const USER_PUBLIC_COLUMNS = "id, first_name, created_at";
export type UserPublicRow = { id: number; first_name: string; created_at: string };

export const toOrderSummary = (o: OrderRow) => ({
  id: o.id,
  userId: o.user_id,
  restaurantId: o.restaurant_id,
  status: o.status,
  totalCents: o.total_cents,        // inchangé : le montant à payer (remise déjà déduite)
  createdAt: o.created_at,
  // Étape 7 : champs ajoutés, aucun champ existant renommé ni supprimé
  subtotalCents: o.total_cents + o.discount_cents,
  discountCents: o.discount_cents,
  promoCode: o.promo_code,
});

export const toOrderDetail = (o: OrderRow, items: OrderItemRow[]) => ({
  ...toOrderSummary(o),
  items: items.map((i) => ({
    menuItemId: i.menu_item_id,
    name: i.name,
    quantity: i.quantity,
    unitPriceCents: i.unit_price_cents,
  })),
});

// Profil public : ni e-mail, ni téléphone, ni hash
export const toUserProfile = (u: UserPublicRow) => ({
  id: u.id,
  firstName: u.first_name,
  memberSince: u.created_at,
});

/**
 * Bloc 2 : MON compte (GET /v1/me), vu uniquement par son propriétaire.
 * Le hash du mot de passe n'est jamais lu pour une réponse.
 */
export const ACCOUNT_COLUMNS = "id, first_name, last_name, email, phone, role, created_at";
export type AccountRow = {
  id: number; first_name: string; last_name: string; email: string; phone: string; role: string; created_at: string;
};

export const toAccount = (u: AccountRow) => ({
  id: u.id,
  firstName: u.first_name,
  lastName: u.last_name,
  email: u.email,
  phone: u.phone,
  role: u.role,
  memberSince: u.created_at,
});

/**
 * Bloc 2, étape 10 : ce que voit un partenaire. Pas d'identifiant client : une appli de
 * statistiques n'a pas besoin de savoir QUI a commandé (minimisation, RGPD, cas 4).
 */
export const toPartnerOrder = (o: OrderRow) => ({
  id: o.id,
  restaurantId: o.restaurant_id,
  status: o.status,
  totalCents: o.total_cents,
  subtotalCents: o.total_cents + o.discount_cents,
  discountCents: o.discount_cents,
  createdAt: o.created_at,
});
