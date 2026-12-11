import type { Request, Response, NextFunction } from "express";
import { ApiError } from "./errors.js";

/**
 * Limiteur de débit par seau de jetons (token bucket), un seau par client.
 *
 * - Chaque client a un seau de `capacity` jetons. Une requête consomme un jeton.
 * - Le seau se remplit de `refillPerSec` jetons par seconde, sans dépasser `capacity`.
 * - Seau vide : 429 + Retry-After (secondes avant le prochain jeton). La requête
 *   s'arrête ici : ni lecture du corps, ni route, ni base de données.
 *
 * Le seau absorbe une rafale normale (ouverture de l'appli) tout en plafonnant le débit
 * moyen, sans l'effet « double rafale » d'une fenêtre fixe (100 req à 59 s, puis 100 à 61 s).
 *
 * Compteurs en mémoire du processus : valables pour UN serveur. Sur 3 serveurs,
 * voir DECISIONS.md (étape 6) : il faut un compteur partagé (Redis).
 */

export type RateLimitOptions = {
  capacity: number;                // rafale maximale
  refillPerSec: number;            // débit moyen autorisé
  keyOf: (req: Request) => string; // qui est compté
  name?: string;                   // pour le message d'erreur
};

type Bucket = { tokens: number; updatedAt: number };

export function rateLimit({ capacity, refillPerSec, keyOf, name = "requêtes" }: RateLimitOptions) {
  const buckets = new Map<string, Bucket>();

  // Ménage : un seau redevenu plein équivaut à un seau absent, on le supprime
  const fullAfterMs = (capacity / refillPerSec) * 1000;
  setInterval(() => {
    const now = Date.now();
    for (const [key, b] of buckets) if (now - b.updatedAt >= fullAfterMs) buckets.delete(key);
  }, 60_000).unref();

  return (req: Request, res: Response, next: NextFunction): void => {
    const key = keyOf(req);
    const now = Date.now();
    const b = buckets.get(key) ?? { tokens: capacity, updatedAt: now };

    // Remplissage depuis le dernier passage
    b.tokens = Math.min(capacity, b.tokens + ((now - b.updatedAt) / 1000) * refillPerSec);
    b.updatedAt = now;
    buckets.set(key, b);

    res.set("RateLimit-Limit", String(capacity));

    if (b.tokens < 1) {
      const retryAfter = Math.ceil((1 - b.tokens) / refillPerSec);
      res.set("RateLimit-Remaining", "0");
      res.set("Retry-After", String(retryAfter));
      throw new ApiError(429, "rate-limited", "Trop de requêtes",
        `Limite de ${capacity} ${name} en rafale, puis ${refillPerSec} par seconde, dépassée. ` +
        `Réessayez dans ${retryAfter} s (en-tête Retry-After).`,
        { retryAfterSeconds: retryAfter });
    }

    b.tokens -= 1;
    res.set("RateLimit-Remaining", String(Math.floor(b.tokens)));
    next();
  };
}

// Pas d'authentification avant le bloc 2 : le seul identifiant fiable est l'adresse IP.
// req.ip = adresse de la connexion TCP. « trust proxy » reste désactivé : sinon n'importe qui
// pourrait changer d'identité en envoyant un faux en-tête X-Forwarded-For.
const byIp = (req: Request) => req.ip ?? req.socket.remoteAddress ?? "inconnu";

export const apiRateLimit = rateLimit({
  capacity: Number(process.env.RATE_LIMIT_BURST ?? 60),
  refillPerSec: Number(process.env.RATE_LIMIT_PER_SEC ?? 1),
  keyOf: byIp,
});
