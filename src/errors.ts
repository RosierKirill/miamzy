import type { Request, Response, NextFunction } from "express";

/**
 * Une seule forme pour toutes les erreurs : Problem Details (RFC 9457).
 * Toute erreur de l'API passe par cette classe, puis par errorHandler.
 */
export class ApiError extends Error {
  constructor(
    public status: number,
    public type: string,
    public title: string,
    public detail: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(detail);
  }
}

// Raccourcis pour les erreurs courantes
export const notFound = (what: string, id: number | string) =>
  new ApiError(404, "not-found", "Ressource introuvable", `${what} ${id} n'existe pas.`);

export const badRequest = (detail: string, extra: Record<string, unknown> = {}) =>
  new ApiError(400, "bad-request", "Requête invalide", detail, extra);

export const validationError = (errors: { field: string; message: string }[]) =>
  new ApiError(
    422,
    "validation-error",
    "Données invalides",
    "Certains champs ne respectent pas le contrat. Corrigez-les puis renvoyez la requête.",
    { errors },
  );

export const conflict = (type: string, title: string, detail: string) =>
  new ApiError(409, type, title, detail);

function send(res: Response, req: Request, err: ApiError): void {
  res
    .status(err.status)
    .type("application/problem+json")
    .json({
      type: `/errors/${err.type}`,
      title: err.title,
      status: err.status,
      detail: err.detail,
      instance: req.originalUrl,
      ...err.extra,
    });
}

// Route inconnue
export function notFoundHandler(req: Request, res: Response): void {
  send(res, req, new ApiError(404, "route-not-found", "Route inconnue",
    `${req.method} ${req.path} n'existe pas. Consultez le contrat (openapi.yaml).`));
}

// Filet final : rien ne sort jamais sans passer ici
export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof ApiError) return send(res, req, err);

  // JSON illisible : erreur du client (400), jamais un 500
  const e = err as { type?: string; status?: number };
  if (e?.type === "entity.parse.failed") {
    return send(res, req, badRequest("Le corps de la requête n'est pas du JSON valide."));
  }
  if (e?.type === "entity.too.large") {
    return send(res, req, new ApiError(413, "payload-too-large", "Corps trop volumineux",
      "Le corps de la requête dépasse la taille autorisée."));
  }

  // Erreur imprévue : on la journalise, mais on ne divulgue aucun détail interne
  console.error(err);
  send(res, req, new ApiError(500, "internal-error", "Erreur interne",
    "Une erreur inattendue s'est produite. Réessayez plus tard."));
}
