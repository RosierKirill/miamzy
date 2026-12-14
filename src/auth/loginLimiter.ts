import { config } from "../config.js";
import { ApiError } from "../errors.js";

/**
 * Bloc 2, étape 6 : on ne peut pas essayer des mots de passe en série (cas 2).
 *
 * Deux compteurs d'échecs, sur une fenêtre de 15 min :
 * - par COMPTE (e-mail) : 5 échecs = compte bloqué 15 min, même avec le bon mot de passe.
 *   Arrête l'attaque ciblée sur un compte, même répartie sur 1 000 adresses IP.
 * - par ADRESSE IP : 30 échecs = IP bloquée 15 min. Arrête le « password spraying »
 *   (un mot de passe courant essayé sur des milliers de comptes différents).
 * Le blocage est vérifié AVANT de vérifier le mot de passe : pendant le blocage, la
 * bonne réponse est refusée aussi (sinon l'attaquant saurait qu'il a trouvé).
 * Mémoire du processus : un seul serveur (voir DECISIONS.md, même limite qu'au bloc 1).
 */

type Counter = { failures: number; firstAt: number; lockedUntil: number };
const byAccount = new Map<string, Counter>();
const byIp = new Map<string, Counter>();

const now = () => Date.now();
const windowMs = () => config.loginLockSeconds * 1000;

function current(map: Map<string, Counter>, key: string): Counter {
  const c = map.get(key);
  if (!c || (c.lockedUntil < now() && now() - c.firstAt > windowMs())) {
    const fresh = { failures: 0, firstAt: now(), lockedUntil: 0 };
    map.set(key, fresh);
    return fresh;
  }
  return c;
}

// Ménage : les compteurs périmés disparaissent
setInterval(() => {
  for (const map of [byAccount, byIp]) {
    for (const [k, c] of map) if (c.lockedUntil < now() && now() - c.firstAt > windowMs()) map.delete(k);
  }
}, 60_000).unref();

/** Masque l'e-mail dans les journaux : assez pour enquêter, pas assez pour constituer une liste. */
export const maskEmail = (email: string) => email.replace(/^(.{0,2})[^@]*/, "$1***");

/** Lève un 429 + Retry-After si le compte ou l'IP est bloqué. */
export function assertNotLocked(email: string, ip: string, setHeader: (name: string, value: string) => void) {
  const locked = [current(byAccount, email), current(byIp, ip)].filter((c) => c.lockedUntil > now());
  if (locked.length === 0) return;
  const retryAfter = Math.ceil((Math.max(...locked.map((c) => c.lockedUntil)) - now()) / 1000);
  setHeader("Retry-After", String(retryAfter));
  console.warn(`[auth] tentative pendant un blocage compte=${maskEmail(email)} ip=${ip}`);
  throw new ApiError(429, "too-many-login-attempts", "Trop de tentatives de connexion",
    `Trop d'échecs de connexion. Réessayez dans ${retryAfter} s (en-tête Retry-After), ou réinitialisez votre mot de passe.`,
    { retryAfterSeconds: retryAfter });
}

export function recordFailure(email: string, ip: string) {
  const acc = current(byAccount, email), net = current(byIp, ip);
  acc.failures++; net.failures++;
  if (acc.failures >= config.loginMaxFailures) acc.lockedUntil = now() + windowMs();
  if (net.failures >= config.loginIpMaxFailures) net.lockedUntil = now() + windowMs();
  // Journal : qui, d'où, combien. JAMAIS le mot de passe tenté (souvent le vrai, avec une faute de frappe)
  console.warn(`[auth] échec de connexion compte=${maskEmail(email)} ip=${ip} échecs_compte=${acc.failures} échecs_ip=${net.failures}` +
    (acc.lockedUntil > now() ? ` → compte bloqué ${config.loginLockSeconds} s` : "") +
    (net.lockedUntil > now() ? ` → IP bloquée ${config.loginLockSeconds} s` : ""));
}

export function recordSuccess(email: string) {
  byAccount.delete(email);
}
