import { SignJWT, jwtVerify, errors as joseErrors } from "jose";
import { randomUUID } from "node:crypto";
import { config, jwtSecret } from "../config.js";
import { db } from "../db.js";
import { ApiError } from "../errors.js";

/**
 * Jetons JWT signés en HS256 (bloc 2, étapes 2, 3 et 10).
 *
 * - On VÉRIFIE la signature (jwtVerify), on ne se contente jamais de décoder (cas 3).
 * - Un seul algorithme accepté : HS256. Un jeton « alg: none » ou signé autrement est refusé.
 * - Émetteur et audience vérifiés : un jeton émis pour une autre appli n'est pas accepté.
 * - Contenu minimal : identifiant, rôle, expiration. Jamais d'e-mail, de mot de passe ni de donnée perso.
 */

export type UserRole = "client" | "courier" | "admin";
export type Role = UserRole | "partner";

export type Principal =
  | { kind: "user"; userId: number; role: UserRole; courierId: number | null }
  | { kind: "grant"; role: "partner"; grantId: string; scope: string; restaurantId: number | null; userId: number | null };

const ISSUER = "miamzy-api";
const AUDIENCE = "miamzy";
const ALG = "HS256";
const USER_ROLES: readonly string[] = ["client", "courier", "admin"];

/** Jeton de connexion : 15 minutes au plus. */
export async function signUserToken(user: { id: number; role: UserRole; courier_id: number | null }) {
  const ttl = config.jwtTtlSeconds;
  const claims: Record<string, unknown> = { typ: "user", role: user.role };
  if (user.courier_id !== null) claims.cid = user.courier_id; // le livreur sait quelle position il peut envoyer
  const token = await new SignJWT(claims)
    .setProtectedHeader({ alg: ALG, typ: "JWT" })
    .setSubject(String(user.id))
    .setIssuer(ISSUER).setAudience(AUDIENCE)
    .setIssuedAt().setExpirationTime(`${ttl}s`)
    .setJti(randomUUID())
    .sign(jwtSecret());
  return { accessToken: token, tokenType: "Bearer", expiresIn: ttl };
}

/** Jeton limité (partenaire ou accord OAuth) : il ne porte qu'un identifiant d'accord, vérifié en base à chaque appel. */
export async function signGrantToken(grantId: string, scope: string, expiresAt: Date) {
  return new SignJWT({ typ: "grant", scope })
    .setProtectedHeader({ alg: ALG, typ: "JWT" })
    .setSubject(`grant:${grantId}`)
    .setIssuer(ISSUER).setAudience(AUDIENCE)
    .setIssuedAt().setExpirationTime(Math.floor(expiresAt.getTime() / 1000))
    .setJti(grantId)
    .sign(jwtSecret());
}

export const unauthorized = (type: string, detail: string) =>
  new ApiError(401, type, "Authentification requise", detail);

/** Vérifie un jeton et renvoie qui appelle. Toute anomalie = 401, sans dire laquelle à l'attaquant. */
export async function verifyToken(token: string): Promise<Principal> {
  let payload;
  try {
    ({ payload } = await jwtVerify(token, jwtSecret(), { algorithms: [ALG], issuer: ISSUER, audience: AUDIENCE }));
  } catch (e) {
    if (e instanceof joseErrors.JWTExpired) {
      throw unauthorized("token-expired", "Votre jeton a expiré. Reconnectez-vous (POST /v1/auth/login) pour en obtenir un nouveau.");
    }
    throw unauthorized("invalid-token", "Jeton invalide. Reconnectez-vous (POST /v1/auth/login) pour en obtenir un nouveau.");
  }

  if (payload.typ === "user" && typeof payload.role === "string" && USER_ROLES.includes(payload.role) && /^\d+$/.test(payload.sub ?? "")) {
    return {
      kind: "user",
      userId: Number(payload.sub),
      role: payload.role as UserRole,
      courierId: typeof payload.cid === "number" ? payload.cid : null,
    };
  }

  if (payload.typ === "grant" && typeof payload.jti === "string") {
    // Révocation (étapes 10 et 12) : l'accord doit exister et ne pas être retiré
    const g = db.prepare("SELECT id, scope, restaurant_id, user_id, revoked_at, expires_at FROM grants WHERE id = ?")
      .get(payload.jti) as { id: string; scope: string; restaurant_id: number | null; user_id: number | null; revoked_at: string | null; expires_at: string } | undefined;
    if (g && g.revoked_at === null && g.expires_at > new Date().toISOString()) {
      return { kind: "grant", role: "partner", grantId: g.id, scope: g.scope, restaurantId: g.restaurant_id, userId: g.user_id };
    }
    throw unauthorized("token-revoked", "Cet accès a été révoqué ou a expiré. Demandez un nouvel accès.");
  }

  throw unauthorized("invalid-token", "Jeton invalide. Reconnectez-vous (POST /v1/auth/login) pour en obtenir un nouveau.");
}
