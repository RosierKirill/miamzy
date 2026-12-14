import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startApi, expectProblem } from "./helpers.js";

/**
 * Limite de débit (étape 6). Fichier séparé : il tourne dans son propre processus, avec une
 * limite basse (rafale de 5, 1 jeton toutes les 100 s), sans gêner les autres tests.
 */

let api: Awaited<ReturnType<typeof startApi>>;
let token: string; // jeton signé directement : se connecter consommerait la rafale de 5
before(async () => {
  api = await startApi({ RATE_LIMIT_BURST: "5", RATE_LIMIT_PER_SEC: "0.01" });
  token = await api.tokenFor(301);
});
after(async () => { await api.close(); });

test("au-delà de la limite : 429 + Retry-After, sans toucher la base, et un autre client passe toujours", async () => {
  const statuses: number[] = [];
  for (let i = 0; i < 5; i++) statuses.push((await api.request("GET", "/orders/1", { token })).status);
  assert.deepEqual(statuses, [200, 200, 200, 200, 200], "la rafale autorisée passe");

  api.sqlLog.length = 0;
  const blocked = await api.request("GET", "/orders/1", { token });
  expectProblem(assert, blocked, 429, "rate-limited");
  assert.ok(Number(blocked.headers["retry-after"]) >= 1, "Retry-After indique quand réessayer");
  assert.equal(blocked.headers["ratelimit-remaining"], "0");
  assert.equal(api.sqlLog.length, 0, "une requête refusée n'exécute aucune requête SQL");

  const other = await api.request("GET", "/orders/1", { token, from: "::1" });
  assert.equal(other.status, 200, "un 2e client n'est pas bloqué par le premier");
  assert.equal(other.json.id, 1);
});
