# Journal de prompts — Rosier Kirill

IA utilisée : Claude (Claude Code). Je décide, l'IA exécute.

## Étape 0 — Choisir et décrire

> Voici mes choix : TypeScript, Express 5, SQLite. Ressources `orders`, `restaurants`, `users`, `payments`. Routes : `GET /orders`, `GET /orders/{id}`, `POST /restaurants/{id}/orders`, `POST /orders/{id}/payments`, `GET /users/{id}`. Montants en centimes entiers, dates en ISO 8601 UTC, erreurs en Problem Details. Écris le contrat OpenAPI 3.1 correspondant, avec les réponses d'erreur de chaque route.

> Tiens `DECISIONS.md` à jour à chaque étape : ce que j'ai décidé, pourquoi, et ce que j'ai écarté.

## Étape 1 — Les cinq routes qui marchent

> Implémente les 5 routes de `openapi.yaml` sous `/v1`, avec better-sqlite3. Le total d'une commande est calculé par le serveur à partir des prix du menu. Création : 201 + en-tête `Location`. Écris aussi un script de seed reproductible (graine fixe, sans dépendance) : 300 utilisateurs, 20 restaurants, 5 000 commandes.

## Étape 2 — Des erreurs qui disent la vérité

> Voici mon tableau des 12 façons dont mes routes peuvent échouer, avec le code choisi pour chacune (voir `DECISIONS.md`). Implémente-le avec une seule classe `ApiError` et un seul gestionnaire d'erreurs Express au format Problem Details. Les routes font `throw`, jamais `res.status(4xx)`.

## Étape 3 — Une liste qui ne déborde jamais

> Pagine `GET /v1/orders` par curseur : 20 par défaut, plafond à 100 (plafonner, ne pas refuser). La base ne doit lire que la page demandée : pas de `SELECT *` suivi d'un `slice`. Le curseur doit être opaque pour le client.

## Étape 4 — Un paiement qui peut être rejoué

> Rends le paiement idempotent : en-tête `Idempotency-Key` généré par le client (un UUID), obligatoire (400 sans clé). Stocke la clé en base avec une empreinte de la requête et la réponse envoyée, pendant 24 h. Au 2e envoi avec la même clé, renvoie exactement la même réponse sans débiter de nouveau. Même clé pour une autre requête : 422. Requête encore en cours : 409. Écris un script de preuve : 3 envois avec la même clé, puis le contenu de la table des paiements.

## Étape 5 — Un profil sans fuite

> Le profil ne doit renvoyer que `id`, `firstName` et `memberSince`. En plus du DTO en liste blanche, ne lis que ces colonnes en SQL, pour qu'une colonne ajoutée demain ne sorte jamais. Écris un script qui cherche l'e-mail, le téléphone et le hash de l'utilisateur dans les réponses de toutes les routes.

## Étape 6 — Un compteur à l'entrée

> Ajoute une limite de débit par adresse IP, en seau de jetons : rafale de 60, puis 1 requête par seconde, réglable par variables d'environnement. Le compteur passe avant la lecture du corps et avant toute requête SQL. Au-delà : 429 au format Problem Details, avec `Retry-After`. Preuve : une boucle de 200 requêtes, un 2e client qui n'est pas bloqué, et le nombre de requêtes SQL exécutées.

## Étape 7 — Une évolution sans casse

> Ajoute les codes promo sans rien casser : `promoCode` facultatif à la création, remise calculée une seule fois et enregistrée avec la commande. `totalCents` garde son sens (le montant à payer), et ajoute `subtotalCents`, `discountCents` et `promoCode`. Code inconnu ou expiré : 422. Migration additive de la base. Avant de modifier le code, enregistre les réponses actuelles, pour prouver ensuite qu'aucun champ existant n'a changé.

## Étape 8 — Le filet de sécurité

> Écris les tests avec `node:test`, sur une base SQLite en mémoire : double paiement, paiement sans clé, liste plafonnée, profil sans fuite, 404, erreurs 400 et 422, création 201, code promo, limite de débit. Chaque test vérifie une valeur métier, pas seulement le code HTTP. Écris aussi un script qui sabote chaque protection sur une copie du projet et vérifie qu'un test passe au rouge.

## Étape 9 (bonus) — Le téléphone du livreur

> Ajoute la position du livreur : `PUT /v1/couriers/{id}/location` remplace la dernière position, `GET` la lit, et une seule position est gardée par livreur. Limite par livreur : rafale de 3, puis 1 toutes les 2,5 s, avec un 429 sans écriture en base. Démonstration avec deux livreurs simulés.
