import http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Démarre l'API sur une base SQLite EN MÉMOIRE, remplie par le vrai script de seed
 * (300 utilisateurs, 20 restaurants, 5 000 commandes). miamzy.db n'est jamais touchée.
 *
 * Les variables d'environnement doivent être posées AVANT d'importer db.ts et rateLimit.ts :
 * d'où les import() dynamiques. Chaque fichier de test tourne dans son propre processus
 * (comportement par défaut de node --test), donc chacun a sa propre base et ses propres compteurs.
 */
export async function startApi(env: Record<string, string> = {}) {
  process.env.DB_PATH = ":memory:";
  process.env.RATE_LIMIT_BURST ??= "100000"; // la limite de débit ne gêne pas les autres tests
  Object.assign(process.env, env);

  const log = console.log;
  console.log = () => {};                   // le seed affiche un résumé : on le coupe
  await import("../src/seed.js");
  console.log = log;

  const { db } = await import("../src/db.js");
  const { app } = await import("../src/app.js");
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  const port = (server.address() as AddressInfo).port;

  // Espion : toutes les requêtes SQL préparées pendant les tests (preuve qu'une route touche ou non la base)
  const sqlLog: string[] = [];
  const prepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => { sqlLog.push(sql); return prepare(sql); }) as typeof db.prepare;

  const request = (method: string, path: string,
    opts: { body?: unknown; rawBody?: string; headers?: Record<string, string>; from?: string } = {}) =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string; json: any }>((resolve, reject) => {
      const payload = opts.rawBody ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body));
      const req = http.request({
        host: "127.0.0.1", port, path: `/v1${path}`, method, agent: false,
        localAddress: opts.from ?? "127.0.0.1", // 127.0.0.2 = un autre client
        headers: { ...(payload !== undefined ? { "Content-Type": "application/json" } : {}), ...opts.headers },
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

  return { db, request, sqlLog, close: () => new Promise((r) => server.close(r)) };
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
