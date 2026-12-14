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

---

# Bloc 2 — Attaquer, puis sécuriser

Partie 1 (études de cas) : rédigée dans `REPONSES-BLOC2.md`. Partie 2 : je décide, l'IA exécute ; chaque ligne relue avec les 8 règles du cours en tête.

## Étape 1 — Comptes et rôles

> Ajoute des comptes à l'API : rôles `client`, `courier`, `admin` dans `users.role` (migration additive, rien de renommé), et `users.courier_id` pour relier un compte à sa fiche livreur. Mots de passe hachés avec scrypt de `node:crypto` (N = 2^15, sel aléatoire par mot de passe, paramètres stockés dans le hash), comparaison en temps constant. `POST /v1/auth/register` lit seulement email, password, firstName, lastName, phone et crée TOUJOURS un client. Aucune route ne crée d'admin : le seed crée 1 admin et 1 compte par livreur.

## Étape 2 — Connexion et jeton

> `POST /v1/auth/login` avec la bibliothèque `jose` : jeton HS256, 15 min au plus (`JWT_TTL_SECONDS`, plafonné à 900), contenu minimal (sub, role, typ, iss, aud, iat, exp, jti ; cid pour un livreur). Mauvais identifiants : 401 avec le même message et la même durée que le compte existe ou non (scrypt sur un hash factice). Monte un middleware `authenticate` sur tout /v1 après les routes publiques. Jeton expiré : 401 `token-expired`.

## Étape 3 — Jeton infalsifiable

> Vérifie le jeton avec `jwtVerify`, un seul algorithme accepté (HS256), émetteur et audience vérifiés. Refuse 401 un jeton modifié, sans signature (`alg: none`) ou signé avec une autre clé, sans dire laquelle des vérifications a échoué.

## Étapes 4 et 5 — Chacun ses commandes, routes réservées

> L'identité vient uniquement du jeton. Écris une fonction `orderScope(auth)` qui renvoie un fragment SQL fixe selon le rôle (client : ses commandes, livreur : celles qu'il livre, admin : toutes) et utilise-la dans la liste, la lecture et le changement de statut. La commande, le profil ou le paiement d'un autre : 404, identique à un id inexistant. Refus par défaut : un `secureRouter()` qui oblige chaque route à déclarer ses rôles, et un test qui parcourt toutes les routes de l'app. Ajoute `GET /v1/admin/orders` (admin) et `PATCH /v1/orders/{id}` (livreur de la commande ou admin, `paid → delivered` seulement). Range la clé d'idempotence par compte.

## Étape 6 — Force brute

> Compte les échecs de connexion par compte (5 → blocage 15 min) ET par IP (30 → blocage 15 min). Le blocage est vérifié avant le mot de passe : 429 + Retry-After même avec le bon mot de passe. Journalise chaque échec avec l'e-mail masqué et l'IP, jamais le mot de passe tenté.

## Étapes 7 et 8 — Champs, valeurs, injection

> Liste blanche des champs pour chaque route d'écriture, tout le reste est ignoré : `PATCH /v1/me` (firstName, lastName, phone), statut de commande dans une liste fermée (422 sinon). Ajoute `GET /v1/restaurants?q=` publique, requête paramétrée, `%` et `_` échappés, 50 résultats au plus. Écris un test qui lit le code source et échoue si un `${…}` autre que nos constantes apparaît dans un `prepare()`.

## Étape 9 — Secrets

> Aucun secret dans le code : `src/config.ts` lit `.env` (ignoré par Git) sans écraser l'environnement, refuse de démarrer sans `JWT_SECRET` d'au moins 32 caractères. `.env.example` sans valeurs, `npm run setup` qui génère un `.env` aléatoire. Le mot de passe de démo du TP 1 (« motdepasse ») est dans l'historique : remplace-le par `DEMO_PASSWORD`. Le script de preuve cherche les valeurs du `.env` et des motifs de secrets dans tout l'historique.

## Étape 10 — Jeton partenaire

> `POST /v1/admin/partner-tokens` : un accord en base (table `grants`) limité à la lecture des commandes d'UN restaurant, 30 jours, révocable par `DELETE`. Le jeton ne porte que l'id de l'accord, relu en base à chaque appel. `GET /v1/restaurants/{id}/orders` pour l'admin et le partenaire (autre restaurant : 403), sans `userId` dans les réponses partenaire.

## Étape 11 — Tests de sécurité

> `test/security.test.ts` : un test par attaque du cours, qui vérifie le code d'erreur ET que rien n'a changé en base. Mets à jour les tests du TP 1 pour qu'ils présentent un jeton, sans changer ce qu'ils vérifient. Remplace `127.0.0.2` (refusé par Windows) par `::1` pour simuler un 2e client. Ajoute au script de sabotage une protection retirée par étape du bloc 2.

## Étape 12 (bonus) — Écran d'autorisation

> Flux authorization code d'OAuth 2 pour StatResto : page « StatResto souhaite lire vos commandes : Refuser / Autoriser » (connexion chez Miamzy, même limite d'échecs), `redirect_uri` comparée à l'identique, `state` renvoyé, code à usage unique de 60 s, échange avec le secret du partenaire, jeton limité au client, `GET` / `DELETE /v1/me/grants` pour révoquer. Page interdite en iframe.
