import { app } from "./app.js";
import { createSchema } from "./db.js";

createSchema();
const PORT = Number(process.env.PORT ?? 3000);
app.listen(PORT, () => console.log(`Miamzy API sur http://localhost:${PORT}/v1`));
