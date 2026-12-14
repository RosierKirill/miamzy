import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startApi, expectProblem } from "./helpers.js";

/** Étape 9 (bonus) : position du livreur. Processus séparé : seaux de livreurs neufs. */

let api: Awaited<ReturnType<typeof startApi>>;
let admin: string;
const courierToken: Record<number, string> = {}; // jeton du livreur n° X (comptes 302 à 331 du seed)
before(async () => {
  api = await startApi();
  admin = await api.tokenFor(301);
  for (const id of [5, 7, 8]) courierToken[id] = await api.tokenFor(301 + id);
});
after(async () => { await api.close(); });

const lyon = { lat: 45.757814, lng: 4.832011 };

test("un livreur envoie sa position (201 puis 200), un client la lit, et seule la dernière est gardée", async () => {
  const unknown = await api.request("GET", "/couriers/5/location", { token: admin });
  expectProblem(assert, unknown, 404, "location-unknown");

  const first = await api.request("PUT", "/couriers/5/location", { token: courierToken[5], body: lyon });
  assert.equal(first.status, 201);
  assert.equal(first.headers.location, "/v1/couriers/5/location");

  const moved = await api.request("PUT", "/couriers/5/location", { token: courierToken[5], body: { lat: 45.76, lng: 4.84 } });
  assert.equal(moved.status, 200, "remplacer une position existante n'en crée pas une nouvelle");

  const read = await api.request("GET", "/couriers/5/location", { token: admin, from: "::1" });
  assert.equal(read.status, 200);
  assert.deepEqual([read.json.lat, read.json.lng], [45.76, 4.84], "le client lit la dernière position");
  assert.deepEqual(Object.keys(read.json).sort(), ["courierId", "firstName", "lat", "lng", "updatedAt"]);

  const courier = api.db.prepare("SELECT phone FROM couriers WHERE id = 5").get() as { phone: string };
  assert.ok(!read.text.includes(courier.phone), "le téléphone du livreur ne sort jamais");
  const rows = api.db.prepare("SELECT COUNT(*) AS n FROM courier_locations WHERE courier_id = 5").get() as { n: number };
  assert.equal(rows.n, 1, "une seule ligne par livreur");

  const bad = await api.request("PUT", "/couriers/5/location", { token: courierToken[5], body: { lat: 123, lng: "est" } });
  expectProblem(assert, bad, 422, "validation-error");
  assert.deepEqual(bad.json.errors.map((e: any) => e.field), ["lat", "lng"]);
});

test("un téléphone qui envoie trop de positions reçoit des 429, sans écriture en base, et les autres livreurs passent", async () => {
  const statuses: number[] = [];
  for (let i = 0; i < 4; i++) statuses.push((await api.request("PUT", "/couriers/7/location", { token: courierToken[7], body: lyon })).status);
  assert.deepEqual(statuses, [201, 200, 200, 429], "rafale de 3, puis 429");

  api.sqlLog.length = 0;
  const flood = await Promise.all(Array.from({ length: 50 }, () =>
    api.request("PUT", "/couriers/7/location", { token: courierToken[7], body: lyon })));
  assert.ok(flood.every((r) => r.status === 429), "50 positions d'un coup : toutes refusées");
  assert.ok(Number(flood[0].headers["retry-after"]) >= 1);
  assert.equal(api.sqlLog.length, 0, "aucune requête SQL pour les positions refusées");

  // Même adresse IP, autre livreur : son propre seau, il n'est pas ralenti
  const other = await api.request("PUT", "/couriers/8/location", { token: courierToken[8], body: lyon });
  assert.equal(other.status, 201);
});
