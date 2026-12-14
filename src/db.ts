import Database from "better-sqlite3";

const DB_PATH = process.env.DB_PATH ?? "miamzy.db";

// DB_TRACE=1 : chaque requête SQL exécutée est écrite dans les logs (preuve de l'étape 6)
export const db = new Database(DB_PATH, process.env.DB_TRACE === "1" ? { verbose: (sql) => console.log(`[sql] ${sql}`) } : {});
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

export function createSchema(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id            INTEGER PRIMARY KEY,
      first_name    TEXT NOT NULL,
      last_name     TEXT NOT NULL,
      email         TEXT NOT NULL UNIQUE,
      phone         TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      created_at    TEXT NOT NULL,
      role          TEXT NOT NULL DEFAULT 'client' CHECK (role IN ('client', 'courier', 'admin')),
      courier_id    INTEGER REFERENCES couriers(id)   -- compte livreur : quel livreur il est
    );

    CREATE TABLE IF NOT EXISTS restaurants (
      id   INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      city TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS menu_items (
      id            INTEGER PRIMARY KEY,
      restaurant_id INTEGER NOT NULL REFERENCES restaurants(id),
      name          TEXT NOT NULL,
      price_cents   INTEGER NOT NULL CHECK (price_cents > 0)
    );

    CREATE TABLE IF NOT EXISTS orders (
      id            INTEGER PRIMARY KEY,
      user_id       INTEGER NOT NULL REFERENCES users(id),
      restaurant_id INTEGER NOT NULL REFERENCES restaurants(id),
      status        TEXT NOT NULL CHECK (status IN ('pending', 'paid', 'delivered')),
      total_cents   INTEGER NOT NULL,
      created_at    TEXT NOT NULL,
      discount_cents INTEGER NOT NULL DEFAULT 0 CHECK (discount_cents >= 0),
      promo_code    TEXT REFERENCES promo_codes(code),
      courier_id    INTEGER REFERENCES couriers(id)
    );
    CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id);

    CREATE TABLE IF NOT EXISTS order_items (
      order_id         INTEGER NOT NULL REFERENCES orders(id),
      menu_item_id     INTEGER NOT NULL REFERENCES menu_items(id),
      quantity         INTEGER NOT NULL CHECK (quantity > 0),
      unit_price_cents INTEGER NOT NULL,
      PRIMARY KEY (order_id, menu_item_id)
    );

    CREATE TABLE IF NOT EXISTS payments (
      id           INTEGER PRIMARY KEY,
      order_id     INTEGER NOT NULL REFERENCES orders(id),
      amount_cents INTEGER NOT NULL,
      status       TEXT NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed')),
      created_at   TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_payments_order ON payments(order_id);

    -- Étape 4 : une ligne par clé d'idempotence, avec la réponse déjà envoyée
    CREATE TABLE IF NOT EXISTS idempotency_keys (
      key          TEXT PRIMARY KEY,
      fingerprint  TEXT NOT NULL,
      state        TEXT NOT NULL CHECK (state IN ('processing', 'done')),
      status_code  INTEGER,
      content_type TEXT,
      location     TEXT,
      body         TEXT,
      created_at   TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_idempotency_created ON idempotency_keys(created_at);

    -- Étape 7 : codes promo
    CREATE TABLE IF NOT EXISTS promo_codes (
      code       TEXT PRIMARY KEY,                       -- toujours en majuscules
      kind       TEXT NOT NULL CHECK (kind IN ('percent', 'fixed')),
      value      INTEGER NOT NULL CHECK (value > 0),     -- pourcentage, ou centimes si 'fixed'
      expires_at TEXT                                    -- ISO 8601 UTC, NULL = sans fin
    );

    -- Étape 9 (bonus) : livreurs et DERNIÈRE position connue (une ligne par livreur, pas d'historique)
    CREATE TABLE IF NOT EXISTS couriers (
      id         INTEGER PRIMARY KEY,
      first_name TEXT NOT NULL,
      phone      TEXT NOT NULL              -- privé : ne sort jamais de l'API
    );
    CREATE TABLE IF NOT EXISTS courier_locations (
      courier_id INTEGER PRIMARY KEY REFERENCES couriers(id),
      lat        REAL NOT NULL CHECK (lat BETWEEN -90 AND 90),
      lng        REAL NOT NULL CHECK (lng BETWEEN -180 AND 180),
      updated_at TEXT NOT NULL
    );

    -- Bloc 2, étapes 10 et 12 : accès limités accordés à un partenaire. Un jeton partenaire ne porte
    -- que l'id de l'accord : le révoquer ici coupe l'accès immédiatement, sans toucher aux autres.
    CREATE TABLE IF NOT EXISTS oauth_clients (
      client_id    TEXT PRIMARY KEY,
      name         TEXT NOT NULL,
      redirect_uri TEXT NOT NULL,              -- comparée à l'identique : pas de redirection ouverte
      secret_hash  TEXT NOT NULL               -- SHA-256 d'un secret aléatoire de 256 bits
    );
    CREATE TABLE IF NOT EXISTS grants (
      id              TEXT PRIMARY KEY,        -- = jti du jeton
      kind            TEXT NOT NULL CHECK (kind IN ('partner', 'oauth')),
      partner_name    TEXT NOT NULL,
      oauth_client_id TEXT REFERENCES oauth_clients(client_id),
      restaurant_id   INTEGER REFERENCES restaurants(id),  -- étape 10 : commandes d'UN restaurant
      user_id         INTEGER REFERENCES users(id),        -- étape 12 : commandes d'UN client, avec son accord
      scope           TEXT NOT NULL CHECK (scope IN ('orders:read')),
      created_at      TEXT NOT NULL,
      expires_at      TEXT NOT NULL,
      revoked_at      TEXT,
      CHECK ((restaurant_id IS NULL) <> (user_id IS NULL))
    );
    CREATE TABLE IF NOT EXISTS oauth_codes (
      code_hash  TEXT PRIMARY KEY,             -- on ne garde que l'empreinte du code
      grant_id   TEXT NOT NULL REFERENCES grants(id),
      client_id  TEXT NOT NULL REFERENCES oauth_clients(client_id),
      expires_at TEXT NOT NULL,
      used_at    TEXT
    );
  `);

  // Migration additive (étape 7) : on ajoute des colonnes, on n'en renomme ni n'en supprime aucune.
  // Les commandes existantes gardent leur total, avec 0 de remise et aucun code.
  const cols = (db.prepare("PRAGMA table_info(orders)").all() as { name: string }[]).map((c) => c.name);
  if (!cols.includes("discount_cents")) {
    db.exec("ALTER TABLE orders ADD COLUMN discount_cents INTEGER NOT NULL DEFAULT 0 CHECK (discount_cents >= 0)");
  }
  if (!cols.includes("promo_code")) {
    db.exec("ALTER TABLE orders ADD COLUMN promo_code TEXT REFERENCES promo_codes(code)");
  }

  // Bloc 2 : rôles et comptes livreurs (colonnes ajoutées, rien de renommé)
  const userCols = (db.prepare("PRAGMA table_info(users)").all() as { name: string }[]).map((c) => c.name);
  if (!userCols.includes("role")) {
    db.exec("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'client' CHECK (role IN ('client', 'courier', 'admin'))");
  }
  if (!userCols.includes("courier_id")) db.exec("ALTER TABLE users ADD COLUMN courier_id INTEGER REFERENCES couriers(id)");

  // Bloc 2 : statut « delivered » et livreur assigné. SQLite ne sait pas modifier une contrainte CHECK :
  // on reconstruit la table une fois, en gardant toutes les lignes et tous les identifiants.
  const ordersSql = (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'orders'").get() as { sql: string }).sql;
  if (!ordersSql.includes("'delivered'")) {
    db.pragma("foreign_keys = OFF");
    db.transaction(() => {
      db.exec(`
        CREATE TABLE orders_v2 (
          id INTEGER PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES users(id),
          restaurant_id INTEGER NOT NULL REFERENCES restaurants(id),
          status TEXT NOT NULL CHECK (status IN ('pending', 'paid', 'delivered')),
          total_cents INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          discount_cents INTEGER NOT NULL DEFAULT 0 CHECK (discount_cents >= 0),
          promo_code TEXT REFERENCES promo_codes(code),
          courier_id INTEGER REFERENCES couriers(id)
        );
        INSERT INTO orders_v2 (id, user_id, restaurant_id, status, total_cents, created_at, discount_cents, promo_code)
          SELECT id, user_id, restaurant_id, status, total_cents, created_at, discount_cents, promo_code FROM orders;
        DROP TABLE orders;
        ALTER TABLE orders_v2 RENAME TO orders;
        CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id);
      `);
    })();
    db.pragma("foreign_keys = ON");
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_orders_courier ON orders(courier_id)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_orders_restaurant ON orders(restaurant_id)");

  // Codes de référence (données métier, présents dans toute base)
  const insertCode = db.prepare("INSERT OR IGNORE INTO promo_codes (code, kind, value, expires_at) VALUES (?, ?, ?, ?)");
  insertCode.run("BIENVENUE10", "percent", 10, null);            // -10 %
  insertCode.run("MIAM5", "fixed", 500, null);                   // -5,00 €
  insertCode.run("NOEL2025", "percent", 20, "2025-12-31T23:59:59.000Z"); // expiré
}
