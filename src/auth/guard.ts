import { Router, type Request, type Response, type NextFunction, type RequestHandler } from "express";
import { ApiError } from "../errors.js";
import { verifyToken, unauthorized, type Principal, type Role } from "./tokens.js";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request { auth?: Principal }
  }
}

/**
 * Refus par défaut (bloc 2, étape 5).
 *
 * 1. `authenticate` est monté sur tout /v1, APRÈS les quelques routes publiques :
 *    une route ajoutée demain exige un jeton sans que personne n'y pense.
 * 2. Les routes protégées sont déclarées avec `secureRouter()` : impossible de déclarer
 *    une route sans dire quels rôles y ont droit (le type l'exige, et une liste vide
 *    fait planter le démarrage). Un rôle absent de la liste reçoit 403.
 * 3. Un test parcourt toutes les routes de l'application et vérifie qu'aucune n'échappe à 1 et 2.
 */
export async function authenticate(req: Request, res: Response, next: NextFunction) {
  const header = req.get("Authorization");
  const match = header?.match(/^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*)$/);
  try {
    if (!header) {
      throw unauthorized("unauthenticated",
        "Cette route exige un jeton. Connectez-vous (POST /v1/auth/login), puis envoyez l'en-tête « Authorization: Bearer <jeton> ».");
    }
    if (!match) throw unauthorized("invalid-token", "En-tête Authorization invalide : attendu « Bearer <jeton> ».");
    req.auth = await verifyToken(match[1]);
  } catch (e) {
    // RFC 6750 : pas de code d'erreur quand aucun jeton n'a été présenté
    if (e instanceof ApiError && e.status === 401) {
      res.set("WWW-Authenticate", header ? `Bearer realm="miamzy", error="invalid_token"` : `Bearer realm="miamzy"`);
    }
    throw e;
  }
  next();
}

export type AllowHandler = RequestHandler & { allowedRoles: readonly Role[] };

export function allow(roles: readonly Role[]): AllowHandler {
  const handler = ((req: Request, _res: Response, next: NextFunction) => {
    if (!req.auth) throw unauthorized("unauthenticated", "Cette route exige un jeton.");
    if (!roles.includes(req.auth.role)) {
      throw new ApiError(403, "forbidden", "Action interdite",
        `Votre rôle (${req.auth.role}) ne permet pas cette action. Rôles autorisés : ${roles.join(", ")}.`);
    }
    next();
  }) as AllowHandler;
  handler.allowedRoles = roles;
  return handler;
}

type Verb = "get" | "post" | "put" | "patch" | "delete";

/** Un routeur où chaque route DOIT déclarer ses rôles. */
export function secureRouter() {
  const router = Router();
  const verb = (m: Verb) => (path: string, roles: readonly Role[], ...handlers: RequestHandler[]) => {
    if (!Array.isArray(roles) || roles.length === 0) {
      throw new Error(`Route ${m.toUpperCase()} ${path} déclarée sans rôle autorisé : refusée au démarrage.`);
    }
    router[m](path, allow(roles), ...handlers);
  };
  return { router, get: verb("get"), post: verb("post"), put: verb("put"), patch: verb("patch"), delete: verb("delete") };
}

/** L'utilisateur connecté (les routes qui n'acceptent que des comptes, pas des jetons partenaires). */
export function currentUser(req: Request) {
  const a = req.auth;
  if (!a || a.kind !== "user") throw new ApiError(403, "forbidden", "Action interdite", "Cette action exige un compte utilisateur.");
  return a;
}
