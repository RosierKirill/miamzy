import http from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";

/** Secrets de test : générés à chaque lancement, jamais écrits nulle part (bloc 2, étape 9). */
export const TEST_SECRETS = {
  JWT_SECRET: randomBytes(48).toString("base64url"),
  DEMO_PASSWORD: `demo-${randomBytes(8).toString("hex")}`,
  ADMIN_PASSWORD: `admin-${randomBytes(8).toString("hex")}`,
  OAUTH_CLIENT_SECRET: randomBytes(32).toString("base64url"),
};

/**
 * Démarre l'API sur une base SQLite EN MÉMOIRE, remplie par le vrai script de seed
 * (300 utilisateurs, 20 restaurants, 5 000 commandes). miamzy.db n'est jamais touchée.
 *
 * Les variables d'environnement doivent être posées AVANT d'importer db.ts et rateLimit.ts :
 * d'où les import() dynamiques. Chaque fichier de test tourne dans son propre processus
 * (comportement par défaut de node --test), donc chacun a sa propre base et ses propres compteurs.
 *
 * Bloc 2 : les comptes viennent du seed (clients 1 à 300, admin 301, livreurs 302 à 331).
 * Deux façons d'obtenir un jeton : `login()` (le vrai parcours, avec Argon2id) ou `tokenFor()`
 * (signé directement avec la clé de test : rapide, et ne consomme pas la limite de débit).
 */
export async function startApi(env: Record<string, string> = {}) {
  process.env.DB_PATH = ":memory:";
  process.env.ENV_FILE = "aucun-fichier-.env-pour-les-tests";
  Object.assign(process.env, TEST_SECRETS);
  process.env.RATE_LIMIT_BURST ??= "100000"; // la limite de débit ne gêne pas les autres tests
  Object.assign(process.env, env);

  const log = console.log;
  console.log = () => {};                   // le seed affiche un résumé : on le coupe
  await import("../src/seed.js");
  console.log = log;

  const { db } = await import("../src/db.js");
  const { app } = await import("../src/app.js");
  const { signUserToken } = await import("../src/auth/tokens.js");
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  const port = (server.address() as AddressInfo).port;

  // Espion : toutes les requêtes SQL préparées pendant les tests (preuve qu'une route touche ou non la base)
  const sqlLog: string[] = [];
  const prepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => { sqlLog.push(sql); return prepare(sql); }) as typeof db.prepare;

  const request = (method: string, path: string,
    opts: { body?: unknown; rawBody?: string; headers?: Record<string, string>; from?: string; token?: string } = {}) =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string; json: any }>((resolve, reject) => {
      const payload = opts.rawBody ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body));
      const req = http.request({
        // from: "::1" = un autre client (IPv6). Windows refuse 127.0.0.2 comme adresse source.
        host: opts.from ?? "127.0.0.1", port, path: `/v1${path}`, method, agent: false,
        headers: {
          ...(payload !== undefined ? { "Content-Type": "application/json" } : {}),
          ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
          ...opts.headers,
        },
      }, (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => {
          let json: any;
          try { json = JSON.parse(text); } catch { json = undefined; }
          resolve({ status: res.statusCode!, headers: res.headers, text, json });
        });
      });
      req.on("error", reject);
      if (payload !== undefined) req.write(payload);
      req.end();
    });

  /** Jeton signé directement pour un utilisateur du seed (ou créé par le test). */
  const tokenFor = async (userId: number) => {
    const u = db.prepare("SELECT id, role, courier_id FROM users WHERE id = ?").get(userId) as
      { id: number; role: "client" | "courier" | "admin"; courier_id: number | null };
    return (await signUserToken(u)).accessToken;
  };
  /** Le vrai parcours de connexion. */
  const login = async (email: string, password: string, from?: string) =>
    request("POST", "/auth/login", { body: { email, password }, from });
  const emailOf = (userId: number) => (db.prepare("SELECT email FROM users WHERE id = ?").get(userId) as { email: string }).email;

  return { db, request, sqlLog, tokenFor, login, emailOf, close: () => new Promise((r) => server.close(r)) };
}

/** Une erreur doit toujours avoir la forme Problem Details (RFC 9457). */
export function expectProblem(assert: typeof import("node:assert/strict"), res: { status: number; headers: http.IncomingHttpHeaders; json: any }, status: number, type: string) {
  assert.equal(res.status, status);
  assert.match(String(res.headers["content-type"]), /^application\/problem\+json/);
  assert.deepEqual(Object.keys(res.json).slice(0, 5), ["type", "title", "status", "detail", "instance"]);
  assert.equal(res.json.type, `/errors/${type}`);
  assert.equal(res.json.status, status);
  assert.ok(res.json.detail.length > 10, "detail doit dire quoi faire");
}
