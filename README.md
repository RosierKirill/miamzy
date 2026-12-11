# API Miamzy

API de livraison de repas. TypeScript, Express 5, SQLite.

## Lancer l'API

Prérequis : Node.js 22 ou plus.

```bash
npm install
npm run seed     # crée miamzy.db : 300 utilisateurs, 20 restaurants, 5 000 commandes, 30 livreurs
npm run dev      # http://localhost:3000/v1, rechargement automatique
```

## Lancer les tests

```bash
npm test                 # 11 tests automatiques, environ 1 s, l'API n'a pas besoin d'être lancée
npm run test:sabotage    # retire chaque protection une par une (sur une copie) : chaque fois, un test doit passer au rouge
npm run typecheck        # vérification des types TypeScript
```

Les tests démarrent leur propre API sur une base SQLite **en mémoire**, remplie par le même script que `npm run seed`. Ils ne touchent jamais `miamzy.db`.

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

Le contrat complet est dans `openapi.yaml`. Les choix sont expliqués dans `DECISIONS.md`, l'usage de l'IA dans `PROMPTS.md`. Les réponses aux 10 études de cas (partie 1) sont dans `REPONSES.md`.

## Les routes

| **N°** | **Besoin** | **Méthode et route** | **Succès** |
|---|---|---|---|
| 1 | Lister les commandes | `GET /v1/orders?limit=20&cursor=…` | 200 |
| 2 | Consulter une commande | `GET /v1/orders/{id}` | 200 |
| 3 | Créer une commande | `POST /v1/restaurants/{restaurantId}/orders` | 201 + `Location` |
| 4 | Payer une commande | `POST /v1/orders/{id}/payments` | 201 + `Location` |
| 5 | Profil d'un utilisateur | `GET /v1/users/{id}` | 200 |
| Bonus | Le livreur envoie sa position | `PUT /v1/couriers/{id}/location` | 201 puis 200 |
| Bonus | Le client lit la position du livreur | `GET /v1/couriers/{id}/location` | 200 |

Montants en centimes entiers, dates en ISO 8601 UTC, erreurs au format Problem Details (RFC 9457).
Limite de débit par IP sur toutes les routes : rafale de 60 requêtes, puis 1 par seconde. Au-delà : 429 + `Retry-After`.
Code promo facultatif à la création (`promoCode` : `BIENVENUE10` -10 %, `MIAM5` -5,00 €) : sans lui, rien ne change.
Le paiement exige un en-tête `Idempotency-Key` (un UUID généré par le client) : renvoyé avec la même clé, il n'est débité qu'une fois.

## Preuves

```bash
bash scripts/preuve-etapes1-3.sh   # lance sa propre API : les 5 routes, 3 erreurs de même forme, la liste plafonnée
bash scripts/preuve-etape4.sh      # API lancée : paiement envoyé 3 fois avec la même clé
node scripts/preuve-etape5.mjs     # API lancée : aucune route ne fuit e-mail, téléphone ni hash
bash scripts/preuve-etape6.sh      # lance sa propre API : 200 requêtes → 200 / 429, 2e client libre
bash scripts/preuve-etape7.sh      # API lancée : même commande avec et sans code promo
npm test && npm run test:sabotage  # étape 8 : tests verts, puis rouges après sabotage
bash scripts/preuve-etape9.sh      # bonus : deux livreurs simulés (lance sa propre API)
```

Les sorties sont rangées dans `preuves/`.

## Exemples

```bash
curl -i http://localhost:3000/v1/orders?limit=3
curl -i http://localhost:3000/v1/orders/1
curl -i -X POST http://localhost:3000/v1/restaurants/3/orders \
  -H 'Content-Type: application/json' \
  -d '{"userId":1,"items":[{"menuItemId":10,"quantity":2}]}'
curl -i -X POST http://localhost:3000/v1/restaurants/3/orders \
  -H 'Content-Type: application/json' \
  -d '{"userId":1,"items":[{"menuItemId":10,"quantity":2}],"promoCode":"BIENVENUE10"}'   # -10 %
curl -i -X POST http://localhost:3000/v1/orders/13/payments \
  -H "Idempotency-Key: $(uuidgen)"   # rejouer avec la même clé ne débite pas deux fois
curl -i http://localhost:3000/v1/users/1
curl -i -X PUT http://localhost:3000/v1/couriers/2/location \
  -H 'Content-Type: application/json' -d '{"lat":45.757814,"lng":4.832011}'
curl -i http://localhost:3000/v1/couriers/2/location
```

## Structure

```
src/
  server.ts      démarrage
  app.ts         middlewares, montage sous /v1, gestion des erreurs
  routes.ts      les 5 routes
  errors.ts      ApiError + gestionnaire unique (Problem Details)
  idempotency.ts middleware Idempotency-Key (paiement rejouable)
  rateLimit.ts   limite de débit (seau de jetons), avant tout accès à la base
  couriers.ts    bonus : position du livreur, limite par livreur
  validation.ts  validation des identifiants
  dto.ts         ce qui sort de l'API, en liste blanche
  db.ts          connexion et schéma SQLite
  seed.ts        jeu de données reproductible
test/
  helpers.ts         démarre l'API sur une base en mémoire, client HTTP, espion SQL
  api.test.ts        8 tests : paiement, liste, profil, 404, erreurs, création, code promo
  rate-limit.test.ts limite de débit (processus séparé, limite basse)
  couriers.test.ts   bonus : position du livreur et livreur qui bugue
scripts/
  sabotage.mjs       sabotage volontaire de chaque protection, sur une copie temporaire
  preuve-etape*.*    scripts qui produisent les fichiers de preuves/
```
