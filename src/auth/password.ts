import { scryptSync, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Hachage des mots de passe (bloc 2, étape 1) : scrypt, intégré à Node.
 * Fonction lente ET gourmande en mémoire exprès : un attaquant qui vole la table ne peut tester
 * que quelques milliers de mots de passe par seconde, contre des milliards avec SHA-256.
 * Un sel aléatoire par mot de passe : deux comptes avec le même mot de passe ont des hash différents.
 *
 * Format stocké : scrypt$N$r$p$sel$hash (paramètres inclus : on peut les durcir plus tard
 * sans casser les anciens comptes).
 */
const N = 2 ** 15, R = 8, P = 1, KEYLEN = 32;
const MAXMEM = 64 * 1024 * 1024;

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, KEYLEN, { N, r: R, p: P, maxmem: MAXMEM });
  return `scrypt$${N}$${R}$${P}$${salt.toString("base64")}$${hash.toString("base64")}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split("$");
  let n = 16384, r = 8, p = 1, salt: Buffer, expected: Buffer;
  if (parts[0] !== "scrypt") return false;
  if (parts.length === 6) {
    [n, r, p] = parts.slice(1, 4).map(Number);
    salt = Buffer.from(parts[4], "base64");
    expected = Buffer.from(parts[5], "base64");
  } else if (parts.length === 3) {
    // Ancien format du TP 1 (scrypt$sel$hash, paramètres par défaut)
    salt = Buffer.from(parts[1]);
    expected = Buffer.from(parts[2], "hex");
  } else {
    return false;
  }
  const actual = scryptSync(password, salt, expected.length, { N: n, r, p, maxmem: MAXMEM });
  return timingSafeEqual(actual, expected); // comparaison en temps constant
}

// Hash d'un mot de passe que personne ne connaît : une connexion sur un e-mail inconnu
// prend le même temps qu'un mauvais mot de passe (pas d'énumération par chronomètre, cas 2)
export const DUMMY_HASH = hashPassword(randomBytes(32).toString("hex"));
