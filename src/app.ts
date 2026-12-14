import "./config.js";
import express from "express";
import { router } from "./routes.js";
import { courierRouter } from "./couriers.js";
import { notFoundHandler, errorHandler } from "./errors.js";
import { apiRateLimit } from "./rateLimit.js";
import { authenticate } from "./auth/guard.js";
import { publicAuthRouter, accountRoutes } from "./auth/routes.js";
import { publicRestaurantRouter, restaurantRouter } from "./restaurants.js";
import { adminRouter } from "./admin.js";
import { publicOAuthRouter, grantRouter } from "./oauth.js";

export const app = express();
app.disable("x-powered-by"); // ne pas annoncer la technologie du serveur

// Le compteur passe en premier : une requête refusée ne lit pas son corps et ne touche pas la base
app.use(apiRateLimit);
app.use(express.json({ limit: "100kb" }));
app.use(express.urlencoded({ extended: false, limit: "10kb" })); // formulaire de l'écran d'autorisation (bonus)

// Bloc 2 : les SEULES routes publiques. Tout ce qui est monté après `authenticate` exige un jeton,
// y compris une route ajoutée demain par quelqu'un qui n'y aurait pas pensé (refus par défaut).
export const PUBLIC_ROUTES = [
  "POST /v1/auth/register", "POST /v1/auth/login", "GET /v1/restaurants",
  "GET /v1/oauth/authorize", "POST /v1/oauth/authorize", "POST /v1/oauth/token",
];
app.use("/v1", publicAuthRouter, publicRestaurantRouter, publicOAuthRouter);

app.use("/v1", authenticate);
app.use("/v1", router);
app.use("/v1", courierRouter);
app.use("/v1", accountRoutes.router);
app.use("/v1", restaurantRouter);
app.use("/v1", adminRouter);
app.use("/v1", grantRouter);
app.use(notFoundHandler);
app.use(errorHandler);
