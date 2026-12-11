import { badRequest } from "./errors.js";

/** Un identifiant d'URL doit être un entier strictement positif. */
export function parseId(raw: string, name = "id"): number {
  if (!/^\d+$/.test(raw) || Number(raw) <= 0 || !Number.isSafeInteger(Number(raw))) {
    throw badRequest(`Le paramètre « ${name} » doit être un entier positif (reçu : « ${raw} »).`);
  }
  return Number(raw);
}

export const isPositiveInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v > 0;
