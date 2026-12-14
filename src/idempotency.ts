import { createHash } from "node:crypto";
import type { Request, Response, NextFunction } from "express";
import { db } from "./db.js";
import { ApiError, badRequest } from "./errors.js";

/**
 * Idempotence par en-tête « Idempotency-Key » (draft IETF httpapi-idempotency-key).
 *
 * - La clé est fabriquée par le client (un UUID) : lui seul sait qu'une requête
 *   renvoyée est un nouvel essai de la même demande, et pas une nouvelle demande.
 * - 1er envoi : la clé est réservée (état « processing »), la route s'exécute,
 *   puis la réponse (code, en-têtes utiles, corps) est enregistrée avec la clé.
 * - Envois suivants : on rejoue la réponse enregistrée, sans réexécuter la route.
 * - Même clé pour une autre requête : 422. Même clé encore en cours : 409.
 * - Les clés sont gardées 24 h.
 * - Bloc 2 : la clé est rangée PAR COMPTE (« <utilisateur>:<clé> »). Un autre utilisateur qui
 *   devine ou vole une clé ne peut pas se faire rejouer la réponse (le reçu) de quelqu'un d'autre.
 */

export const KEY_TTL_MS = 24 * 60 * 60 * 1000;
const KEY_FORMAT = /^[\x21-\x7E]{1,255}$/; // ASCII imprimable, sans espace

type KeyRow = {
  key: string; fingerprint: string; state: "processing" | "done";
  status_code: number | null; content_type: string | null;
  location: string | null; body: string | null; created_at: string;
};

// Empreinte de la requête : même clé + autre route ou autre corps = erreur du client
function fingerprint(req: Request): string {
  return createHash("sha256")
    .update(`${req.method} ${req.baseUrl}${req.path}\n${JSON.stringify(req.body ?? null)}`)
    .digest("hex");
}

export function idempotent(req: Request, res: Response, next: NextFunction): void {
  const clientKey = req.get("Idempotency-Key");
  if (clientKey === undefined) {
    throw new ApiError(400, "idempotency-key-missing", "Clé d'idempotence manquante",
      "Ajoutez un en-tête « Idempotency-Key » contenant un identifiant unique (un UUID) généré par votre application. " +
      "Réutilisez la même valeur si vous renvoyez ce paiement après une coupure réseau : il ne sera débité qu'une fois.");
  }
  if (!KEY_FORMAT.test(clientKey)) {
    throw badRequest("« Idempotency-Key » doit contenir 1 à 255 caractères ASCII imprimables, sans espace (un UUID convient).");
  }

  const owner = req.auth?.kind === "user" ? `user:${req.auth.userId}` : req.auth ? `grant:${req.auth.grantId}` : "anonyme";
  const key = `${owner}:${clientKey}`;
  const fp = fingerprint(req);
  const now = new Date();

  // Purge des clés expirées, puis réservation atomique de la clé
  db.prepare("DELETE FROM idempotency_keys WHERE created_at < ?")
    .run(new Date(now.getTime() - KEY_TTL_MS).toISOString());
  const reserved = db.prepare(
    "INSERT INTO idempotency_keys (key, fingerprint, state, created_at) VALUES (?, ?, 'processing', ?) ON CONFLICT(key) DO NOTHING",
  ).run(key, fp, now.toISOString()).changes === 1;

  if (!reserved) {
    const saved = db.prepare("SELECT * FROM idempotency_keys WHERE key = ?").get(key) as KeyRow;
    if (saved.fingerprint !== fp) {
      throw new ApiError(422, "idempotency-key-reused", "Clé d'idempotence déjà utilisée",
        "Cette clé a déjà servi pour une autre requête. Générez une nouvelle clé pour chaque nouveau paiement.");
    }
    if (saved.state === "processing") {
      throw new ApiError(409, "idempotency-key-in-progress", "Requête déjà en cours",
        "Une requête avec cette clé est encore en traitement. Réessayez dans quelques secondes avec la même clé.");
    }
    // Rejeu : exactement la même réponse que la première fois, sans rien réexécuter
    if (saved.location) res.location(saved.location);
    res.status(saved.status_code!).type(saved.content_type!).send(saved.body);
    return;
  }

  // 1er envoi : on intercepte la réponse (succès ou erreur) pour l'enregistrer avec la clé
  const originalJson = res.json.bind(res);
  res.json = (body: unknown) => {
    if (res.statusCode >= 500) {
      // Notre faute : on libère la clé pour que le client puisse réessayer
      db.prepare("DELETE FROM idempotency_keys WHERE key = ?").run(key);
    } else {
      db.prepare(
        "UPDATE idempotency_keys SET state = 'done', status_code = ?, content_type = ?, location = ?, body = ? WHERE key = ?",
      ).run(
        res.statusCode,
        String(res.get("Content-Type") ?? "application/json"),
        res.get("Location") ?? null,
        JSON.stringify(body),
        key,
      );
    }
    return originalJson(body);
  };
  next();
}
