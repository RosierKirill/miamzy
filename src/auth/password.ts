import argon2 from "argon2";
import { randomBytes } from "node:crypto";

/**
 * Hachage des mots de passe (bloc 2, étape 1) : Argon2id, comme le recommande le cours (notion 2).
 * Fonction lente ET gourmande en mémoire exprès (64 Mo, 3 passes) : un attaquant qui vole la table ne
 * teste que quelques dizaines de mots de passe par seconde et par cœur, contre des milliards avec SHA-256.
 * Le sel (aléatoire, unique par compte) et les paramètres sont rangés dans le hash lui-même :
 *   $argon2id$v=19$m=65536,t=3,p=4$<sel>$<hash>
 * On pourra durcir les paramètres plus tard sans casser les anciens comptes.
 */
const OPTIONS = { type: argon2.argon2id, memoryCost: 65536, timeCost: 3, parallelism: 4 } as const;

export const hashPassword = (password: string): Promise<string> => argon2.hash(password, OPTIONS);

/** Comparaison faite par argon2 (en temps constant). Un hash illisible = refus, jamais une erreur 500. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  if (!stored.startsWith("$argon2")) return false;
  try {
    return await argon2.verify(stored, password);
  } catch {
    return false;
  }
}

// Hash d'un mot de passe que personne ne connaît : une connexion sur un e-mail inconnu
// prend le même temps qu'un mauvais mot de passe (pas d'énumération par chronomètre, cas 2)
export const DUMMY_HASH: Promise<string> = hashPassword(randomBytes(32).toString("hex"));
