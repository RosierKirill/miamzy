import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";

/**
 * Bloc 2, étape 9 : aucun secret dans le code. Tout ce qui est secret vit dans `.env`
 * (ignoré par Git) ou dans les variables d'environnement du serveur. `.env.example` liste
 * les noms, sans valeurs. `npm run setup` génère un `.env` avec des valeurs aléatoires.
 *
 * Une variable déjà posée dans l'environnement n'est jamais écrasée par `.env`
 * (les tests et la production posent les leurs).
 */
const ENV_FILE = process.env.ENV_FILE ?? ".env";
if (existsSync(ENV_FILE)) {
  for (const [k, v] of Object.entries(parseEnv(readFileSync(ENV_FILE, "utf8")))) process.env[k] ??= v;
}

function required(name: string, hint: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Variable d'environnement ${name} manquante. ${hint} (lancez « npm run setup » pour créer .env).`);
  return v;
}

const num = (name: string, fallback: number) => {
  const v = Number(process.env[name] ?? fallback);
  if (!Number.isFinite(v) || v <= 0) throw new Error(`${name} doit être un nombre positif.`);
  return v;
};

/** Clé de signature des jetons : au moins 32 caractères, lue au premier usage. */
export function jwtSecret(): Uint8Array {
  const s = required("JWT_SECRET", "Clé de signature des jetons, au moins 32 caractères aléatoires");
  if (s.length < 32) throw new Error("JWT_SECRET doit faire au moins 32 caractères aléatoires.");
  return new TextEncoder().encode(s);
}

export const config = {
  /** Durée de vie d'un jeton de connexion : 15 min par défaut, jamais plus (étape 2). */
  get jwtTtlSeconds() { return Math.min(num("JWT_TTL_SECONDS", 900), 900); },
  /** Jetons partenaires : révocables en base, donc plus longs (30 jours). */
  get grantTtlSeconds() { return num("GRANT_TTL_SECONDS", 30 * 24 * 3600); },
  /** Étape 6 : 5 échecs sur un compte = blocage 15 min. 30 échecs depuis une IP = blocage aussi. */
  get loginMaxFailures() { return num("LOGIN_MAX_FAILURES", 5); },
  get loginIpMaxFailures() { return num("LOGIN_IP_MAX_FAILURES", 30); },
  get loginLockSeconds() { return num("LOGIN_LOCK_SECONDS", 15 * 60); },
  demoPassword: () => required("DEMO_PASSWORD", "Mot de passe des comptes de démonstration"),
  adminPassword: () => required("ADMIN_PASSWORD", "Mot de passe du compte administrateur de démonstration"),
  oauthClientSecret: () => required("OAUTH_CLIENT_SECRET", "Secret de l'appli partenaire StatResto (bonus OAuth)"),
};
