# API Miamzy

API de livraison de repas. TypeScript, Express 5, SQLite. Bloc 2 : comptes, jetons JWT, rôles, protections contre les attaques du cours.

## Lancer l'API

Prérequis : Node.js 22 ou plus.

```bash
npm install
npm run setup    # crée .env avec des secrets aléatoires (clé de signature, mots de passe de démo). N'écrase jamais un .env existant
npm run seed     # crée miamzy.db : 300 clients, 1 admin, 30 livreurs, 20 restaurants, 5 000 commandes
npm run dev      # http://localhost:3000/v1, rechargement automatique
```

`.env` n'est jamais commité (voir `.env.example` pour la liste des variables). Sans `JWT_SECRET` d'au moins 32 caractères, l'API refuse de démarrer.

## Les comptes de démo

Créés par `npm run seed`. Les mots de passe sont dans **votre** `.env` (générés par `npm run setup`) :

| Rôle | E-mail | Mot de passe |
|---|---|---|
| Client | `lucas.roux.4@exemple.fr` (id 4), `chloe.lefebvre.5@exemple.fr` (id 5) — tout client de 1 à 300 | `DEMO_PASSWORD` |
| Livreur | `livreur1@miamzy.fr` … `livreur30@miamzy.fr` (id 302 à 331) | `DEMO_PASSWORD` |
| Admin | `admin@miamzy.fr` (id 301) | `ADMIN_PASSWORD` |

Un nouveau compte client : `POST /v1/auth/register` (le rôle est toujours `client`). Aucune route ne crée d'admin.

```bash
# Se connecter, puis présenter le jeton (valable 15 min)
TOKEN=$(curl -s -X POST http://localhost:3000/v1/auth/login -H 'Content-Type: application/json' \
  -d '{"email":"lucas.roux.4@exemple.fr","password":"<DEMO_PASSWORD>"}' | node -pe 'JSON.parse(require("fs").readFileSync(0)).accessToken')
curl -i http://localhost:3000/v1/orders -H "Authorization: Bearer $TOKEN"
```

## Lancer les tests

```bash
npm test                 # 26 tests (11 du TP 1 + 15 attaques du bloc 2), environ 5 s, l'API n'a pas besoin d'être lancée
npm run test:sabotage    # retire 26 protections une par une (sur une copie) : chaque fois, un test doit passer au rouge
npm run typecheck        # vérification des types TypeScript
```

Les tests démarrent leur propre API sur une base SQLite **en mémoire**, remplie par le même script que `npm run seed`, avec des secrets générés à chaque lancement. Ils ne touchent ni `miamzy.db` ni `.env`.

### Les attaques rejouées (`test/security.test.ts`)

| **Étape** | **Attaque** | **Ce qui est vérifié** |
|---|---|---|
| 1 | S'inscrire avec `role: admin` | Le compte est client ; le mot de passe n'est lisible ni en base ni dans une réponse |
| 2 | Deviner si un compte existe | Même 401, même message ; jeton ≤ 15 min sans donnée perso ; toutes les routes du TP 1 → 401 sans jeton ; jeton expiré → 401 |
| 3 | Jeton modifié à la main, `alg: none`, autre clé | 401 dans les trois cas, aucune donnée |
| 4 | Lire / payer la commande d'un autre, lire son profil, voler une clé d'idempotence | 404 identique à « n'existe pas », aucun paiement en base, `userId` du corps ignoré |
| 5 | Client sur la route admin, client qui marque « livrée » | 403, rien de modifié ; **toute** route de l'app est publique et listée, ou protégée par jeton + rôles |
| 6 | Force brute sur un compte | 429 + `Retry-After` au 6e essai même avec le bon mot de passe ; journaux sans mot de passe |
| 7 | `role: admin` dans le profil, quantité négative, prix envoyé, statut inventé | Rôle inchangé en base, 422, prix du menu, 422 |
| 8 | Injection SQL dans la recherche | `?q=' OR '1'='1` → 0 résultat ; le code source ne contient aucun SQL construit avec du texte reçu |
| 10 | Jeton partenaire qui écrit ou lit un autre restaurant | 403, rien de créé ; révocation → 401 sans toucher aux autres partenaires |
| 12 | Écran d'autorisation | Refuser / Autoriser, `redirect_uri` pirate refusée, jeton limité au client, révocation, code non rejouable |

### Les tests du TP 1 (toujours verts, avec un jeton)

| **Test** | **Ce qu'il vérifie, au-delà du code de statut** |
|---|---|
| Double paiement | 3 envois avec la même clé = 1 seul paiement en base, 3 corps identiques, montant = total de la commande |
| Paiement sans clé | 400 clair, aucun paiement en base, commande toujours `pending` |
| Liste plafonnée | `limit=100000` → 100 éléments, la requête SQL contient `LIMIT`, la page 2 ne répète pas la page 1 |
| Profil sans fuite | Liste fermée de champs. Les **valeurs** de l'e-mail, du téléphone, du hash et du nom sont absentes de toutes les réponses |
| 404 | Format Problem Details, le message cite l'identifiant manquant |
| Erreurs 400 / 422 | JSON illisible → 400 (jamais 500), panier vide → 422 qui désigne le champ `items` |
| Création | 201 + `Location`, un `totalCents` envoyé par le client est ignoré |
| Code promo | Remise exacte, débitée une seule fois au paiement (cas 9), code expiré → 422 |
| Limite de débit | 429 + `Retry-After`, **zéro requête SQL** pour une requête refusée, un 2e client passe |
| Position du livreur | 201 puis 200, une seule ligne par livreur, pas de téléphone dans la réponse, coordonnées invalides → 422 |
| Livreur qui bugue | 429 dès la 4e position, zéro écriture pour les 50 suivantes, un autre livreur passe |

Le contrat complet est dans `openapi.yaml`. Les choix sont expliqués dans `DECISIONS.md` (bloc 1 puis bloc 2, avec le tableau rôles / droits), l'usage de l'IA dans `PROMPTS.md`. Réponses aux études de cas : `REPONSES.md` (bloc 1), `REPONSES-BLOC2.md` (bloc 2).

## Les routes

Toutes sous `/v1`. 🔓 = publique, sinon `Authorization: Bearer <jeton>` obligatoire (401 sans).

| **Besoin** | **Méthode et route** | **Qui** | **Succès** |
|---|---|---|---|
| Créer un compte client | `POST /auth/register` | 🔓 | 201 |
| Se connecter | `POST /auth/login` | 🔓 | 200 + jeton |
| Chercher un restaurant | `GET /restaurants?q=piz` | 🔓 | 200 |
| Mon compte / le modifier | `GET`, `PATCH /me` | client, livreur, admin | 200 |
| Lister les commandes | `GET /orders?limit=20&cursor=…` | client (les siennes), livreur (ses livraisons), admin (toutes), partenaire | 200 |
| Consulter une commande | `GET /orders/{id}` | idem, sinon 404 | 200 |
| Créer une commande | `POST /restaurants/{restaurantId}/orders` | client | 201 + `Location` |
| Payer une commande | `POST /orders/{id}/payments` (+ `Idempotency-Key`) | le client propriétaire | 201 + `Location` |
| Marquer livrée | `PATCH /orders/{id}` `{"status":"delivered"}` | le livreur de la commande, admin | 200 |
| Profil d'un utilisateur | `GET /users/{id}` | soi-même, admin | 200 |
| Envoyer sa position | `PUT /couriers/{id}/location` | le livreur lui-même | 201 puis 200 |
| Lire la position du livreur | `GET /couriers/{id}/location` | le client qu'il livre, le livreur, admin | 200 |
| Toutes les commandes | `GET /admin/orders` | admin | 200 |
| Jetons partenaires | `POST`, `GET /admin/partner-tokens`, `DELETE /admin/partner-tokens/{id}` | admin | 201 / 200 / 204 |
| Commandes d'un restaurant | `GET /restaurants/{id}/orders` | admin, partenaire de ce restaurant | 200 |
| Bonus OAuth | `GET`, `POST /oauth/authorize` 🔓, `POST /oauth/token` 🔓, `GET`, `DELETE /me/grants/{id}` | | |

Montants en centimes entiers, dates en ISO 8601 UTC, erreurs au format Problem Details (RFC 9457).
Limite de débit par IP sur toutes les routes : rafale de 60 requêtes, puis 1 par seconde. Connexion : 5 échecs sur un compte (ou 30 depuis une IP) = blocage 15 min.
Code promo facultatif à la création (`promoCode` : `BIENVENUE10` -10 %, `MIAM5` -5,00 €).

### Bonus : l'écran d'autorisation

Avec l'API lancée, ouvrir dans un navigateur :

```
http://localhost:3000/v1/oauth/authorize?response_type=code&client_id=statresto&redirect_uri=http%3A%2F%2Flocalhost%3A4000%2Fcallback&scope=orders%3Aread&state=demo
```

Se connecter avec un compte client puis cliquer Autoriser : le navigateur repart vers `http://localhost:4000/callback?code=…` (l'appli StatResto n'existe pas, le code est visible dans la barre d'adresse). Échange du code : `POST /v1/oauth/token` avec `OAUTH_CLIENT_SECRET` (voir `preuves/bloc2/etape12-ecran-autorisation.txt`).

## Preuves

```bash
npm run preuves:bloc2   # bloc 2 : lance sa propre API et écrit preuves/bloc2/etape01 … etape12
```

| Étape | Fichier |
|---|---|
| 1 | `preuves/bloc2/etape01-comptes-et-roles.txt` (capture de la table `users`) |
| 2 | `preuves/bloc2/etape02-connexion.txt` |
| 3 | `preuves/bloc2/etape03-jeton-falsifie.txt` |
| 4 | `preuves/bloc2/etape04-chacun-ses-commandes.txt` |
| 5 | `preuves/bloc2/etape05-routes-reservees.txt` |
| 6 | `preuves/bloc2/etape06-force-brute.txt` |
| 7 | `preuves/bloc2/etape07-champs-et-valeurs.txt` |
| 8 | `preuves/bloc2/etape08-recherche-sans-injection.txt` |
| 9 | `preuves/bloc2/etape09-aucun-secret.txt` (recherche des secrets dans tout l'historique Git) |
| 10 | `preuves/bloc2/etape10-jeton-partenaire.txt` |
| 11 | `preuves/bloc2/etape11-tests.txt`, `preuves/bloc2/etape11-sabotage.txt` |
| 12 | `preuves/bloc2/etape12-ecran-autorisation.txt` et `.html` |

Les preuves du bloc 1 (`preuves/etape*.txt`, scripts `scripts/preuve-etape*`) montrent l'API **avant** l'authentification : leurs scripts appellent les routes sans jeton et reçoivent désormais 401. Les tests du TP 1, eux, passent toujours.

## Structure

```
src/
  server.ts        démarrage
  config.ts        lecture de .env, secrets obligatoires, réglages
  app.ts           middlewares, routes publiques, puis authenticate sur tout /v1 (refus par défaut)
  routes.ts        commandes, paiement, statut, profil (filtre par propriétaire : orderScope)
  restaurants.ts   recherche (sans injection) et commandes d'un restaurant (partenaire)
  admin.ts         routes admin, jetons partenaires
  oauth.ts         bonus : écran d'autorisation, échange du code, accords du client
  couriers.ts      position du livreur
  auth/
    guard.ts       authenticate, allow(rôles), secureRouter (rôles obligatoires)
    tokens.ts      signature et vérification des JWT (HS256 imposé), accords révocables
    password.ts    Argon2id (hachage lent, sel par compte)
    loginLimiter.ts blocage après 5 échecs par compte / 30 par IP
    routes.ts      inscription, connexion, /me
  errors.ts        ApiError + gestionnaire unique (Problem Details)
  idempotency.ts   Idempotency-Key, rangée par compte
  rateLimit.ts     limite de débit (seau de jetons)
  validation.ts    validation des identifiants
  dto.ts           ce qui sort de l'API, en liste blanche
  db.ts            schéma SQLite et migrations additives
  seed.ts          jeu de données reproductible, comptes de démo
test/
  helpers.ts         API sur base en mémoire, secrets de test, jetons (login / tokenFor)
  api.test.ts        8 tests du TP 1
  rate-limit.test.ts limite de débit
  couriers.test.ts   position du livreur
  security.test.ts   15 attaques du bloc 2
scripts/
  setup-env.mjs      génère .env
  preuves-bloc2.ts   preuves du bloc 2
  sabotage.mjs       retire chaque protection sur une copie temporaire
```
