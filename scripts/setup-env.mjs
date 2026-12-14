// Crée .env à partir de .env.example avec des secrets aléatoires (crypto.randomBytes).
// N'écrase jamais un .env existant. Chaque membre du groupe a ses propres valeurs.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";

if (existsSync(".env")) {
  console.log(".env existe déjà : rien n'est modifié.");
  process.exit(0);
}
const random = (bytes) => randomBytes(bytes).toString("base64url");
const values = {
  JWT_SECRET: random(48),          // 64 caractères aléatoires (384 bits)
  DEMO_PASSWORD: random(12),       // 16 caractères
  ADMIN_PASSWORD: random(18),      // 24 caractères
  OAUTH_CLIENT_SECRET: random(32), // 256 bits
};
const env = readFileSync(".env.example", "utf8").replace(/^(\w+)=$/gm, (line, k) => (k in values ? `${k}=${values[k]}` : line));
writeFileSync(".env", env, { mode: 0o600 });
console.log(".env créé avec des secrets aléatoires. Mots de passe de démo : voir DEMO_PASSWORD et ADMIN_PASSWORD dans .env.");
