import express from "express";
import { router } from "./routes.js";
import { courierRouter } from "./couriers.js";
import { notFoundHandler, errorHandler } from "./errors.js";
import { apiRateLimit } from "./rateLimit.js";

export const app = express();

// Le compteur passe en premier : une requête refusée ne lit pas son corps et ne touche pas la base
app.use(apiRateLimit);
app.use(express.json({ limit: "100kb" }));
app.use("/v1", router);
app.use("/v1", courierRouter);
app.use(notFoundHandler);
app.use(errorHandler);
