# Journal de décisions — Groupe : Rosier Kirill

Langage et framework choisis : TypeScript, Node.js 22, Express 5
Base de données choisie : SQLite (better-sqlite3)

| Étape | Ce que j'ai décidé | Pourquoi | Ce que j'ai écarté |
|-------|-------------------|----------|-------------------|
| 0 | TypeScript + Express 5 + SQLite, un seul processus | 5 routes : un framework minimal suffit. Le typage attrape les erreurs de champs avant l'exécution. Express 5 transmet seul les erreurs des routes au gestionnaire d'erreurs. SQLite tient dans un fichier, sans serveur à installer. | NestJS (trop de structure pour 5 routes), microservices et Kubernetes (la Lamborghini), PostgreSQL (un serveur de plus à gérer pour un TP) |
| 0 | Ressources : `orders`, `restaurants`, `users`, `payments`. Routes : `GET /orders`, `GET /orders/{id}`, `POST /restaurants/{id}/orders`, `POST /orders/{id}/payments`, `GET /users/{id}` | Des noms dans l'URL, l'action dans le verbe HTTP. Une commande appartient à un restaurant, d'où l'imbrication à la création. Un paiement est une ressource créée (POST), pas une action `/pay`. | `POST /createOrder`, `POST /orders/{id}/pay` (verbes dans l'URL) |
| 0 | Montants en centimes entiers (`totalCents`), dates en ISO 8601 UTC | Le suffixe `Cents` rend l'unité impossible à rater (cas 8 : « 2490 € »). Les entiers évitent les erreurs d'arrondi des flottants (0,1 + 0,2 ≠ 0,3). L'ISO 8601 est lu nativement par `new Date()` côté front. | Euros en décimal, timestamp Unix (« Invalid Date » du cas 8) |
| 0 | Contrat OpenAPI 3.1 (`openapi.yaml`) écrit avant le code | Le front peut développer contre un faux serveur généré à partir du contrat, et chacun sait ce que contient chaque champ. | Tableau Markdown (pas de génération de doc ni de mock) |
| 1 | Version dans le chemin : `/v1/...` | Visible dans chaque URL et dans les logs, simple à router vers une v2. | Version dans un en-tête (invisible dans le navigateur et les captures) |
| 1 | Jeu de données généré par `src/seed.ts` avec une graine fixe : 300 utilisateurs, 20 restaurants, 113 plats, 5 000 commandes | Mêmes données à chaque lancement, donc des démos et des tests reproductibles. Pas de dépendance externe. | Faker (dépendance en plus, données différentes à chaque lancement) |
| 1 | Création : `201 Created` + en-tête `Location`. Le total est calculé par le serveur | 201 dit au client qu'une ressource est née et où la trouver. Un prix envoyé par le client pourrait être falsifié. | `200 OK`, prix fourni par le client |
| 1 | Paiement : enregistré en `pending`, débit, puis `succeeded` ou `failed` | Si le débit échoue, aucune commande n'apparaît payée à tort (cas 4). | Marquer payé avant de débiter |
| 2 | Toutes les erreurs au format Problem Details (RFC 9457) : `type`, `title`, `status`, `detail`, `instance`, et `errors` pour les 422 | Une seule forme, standard : le front écrit un seul code de gestion d'erreur. `detail` dit quoi corriger. | Format maison `{ ok: false, error: "E42" }` (cas 2) |
| 2 | Une classe `ApiError` + un seul gestionnaire `errorHandler`. Les routes font `throw`, jamais `res.status(4xx)` | Le format est écrit à un seul endroit : impossible d'avoir deux formes d'erreur différentes. | Construire le JSON d'erreur dans chaque route |
| 2 | Codes retenus (voir tableau ci-dessous) | Le code HTTP dit la vérité : 4xx si le client doit corriger, 5xx seulement si c'est la faute de l'API. | Tout en 400, ou tout en 500 |
| 2 | Erreur imprévue : 500 avec un message générique, détail seulement dans les logs serveur | Ne jamais divulguer une stack trace ou une requête SQL au client. | Renvoyer `err.message` brut |
| 2 | Validation en deux temps : d'abord la forme du corps (toutes les erreurs collectées en une fois), ensuite les références en base | Le client corrige tout en un seul aller-retour au lieu de découvrir les erreurs une par une. La base n'est pas interrogée tant que la forme est fausse. | S'arrêter à la première erreur, interroger la base avant de valider la forme |
| 3 | 20 commandes par défaut, 100 au maximum | 20 remplit un écran de mobile ou de back-office. 100 couvre un export ou un tableau large sans qu'une seule requête lise une part notable de la table. | Pas de limite par défaut (5 000 commandes renvoyées, cas 3), maximum à 1 000 |
| 3 | Pagination par curseur (`cursor` = dernier `id` lu, encodé en base64url), pas par numéro de page | `WHERE id > ?` passe par la clé primaire : la base saute directement à la bonne ligne, que ce soit la page 1 ou la page 250 000. Avec `OFFSET`, la base lit puis jette toutes les lignes précédentes (page 250 = 4 980 lignes lues pour en garder 20). Le curseur reste juste si des commandes sont créées pendant la lecture : pas de doublon ni de ligne sautée. Encodé, il reste opaque : son contenu pourra changer sans casser les clients. | `?page=3` avec `OFFSET` (lent sur les grandes tables, doublons quand une commande arrive entre deux pages) |
| 3 | Au-delà du maximum, la taille est plafonnée (`limit=100000` → 100) au lieu de refuser. La taille appliquée est renvoyée dans `limit` | Le client reçoit une réponse utile et voit la taille réellement appliquée. Le plafond protège la base dans tous les cas. Un `limit` négatif, nul ou non numérique reste une erreur 400 : là, la requête est fausse. | Refuser en 400 (pénalise un client qui veut juste « le plus possible »), obéir au client (cas 3) |
| 3 | Lecture de `limit + 1` lignes pour savoir s'il y a une page suivante. `nextCursor` vaut `null` sur la dernière page | Une ligne de plus suffit : pas de `COUNT(*)` sur toute la table à chaque appel. | Renvoyer le nombre total de commandes (un `COUNT(*)` qui grossit avec la table) |

## Étape 3 — La requête envoyée à la base

```sql
SELECT * FROM orders WHERE id > ? ORDER BY id LIMIT ?
-- paramètres : id de la dernière commande lue (0 pour la première page), limit + 1
```

Plan d'exécution SQLite (`EXPLAIN QUERY PLAN`) :

```
SEARCH orders USING INTEGER PRIMARY KEY (rowid>?)
```

La base fait une recherche sur la clé primaire puis s'arrête après `limit + 1` lignes. Elle ne parcourt jamais toute la table, même avec 5 millions de commandes.

| 4 | La clé d'idempotence est fabriquée par le client (un UUID), envoyée dans l'en-tête `Idempotency-Key` | Seule l'application sait qu'une requête renvoyée après une coupure est un nouvel essai de la même demande (cas 4 : Léa n'a cliqué qu'une fois). Une clé fabriquée par le serveur serait différente à chaque envoi. En-tête standard (draft IETF `httpapi-idempotency-key`, utilisé par Stripe). | Clé générée par le serveur, clé dans le corps, déduire le doublon du montant et de l'heure (deux vraies commandes identiques seraient bloquées) |
| 4 | Clés rangées en base dans `idempotency_keys` (clé, empreinte de la requête, état, code, `Location`, corps de la réponse), gardées 24 h | En base plutôt qu'en mémoire : la clé survit à un redémarrage, et la réservation est atomique (`INSERT … ON CONFLICT DO NOTHING` sur la clé primaire). 24 h couvre largement les réessais automatiques d'une appli (quelques secondes à quelques minutes) sans faire grossir la table. Les clés expirées sont supprimées à chaque paiement (index sur `created_at`). | Map en mémoire (perdue au redémarrage, pas partagée entre serveurs), conservation illimitée |
| 4 | Au 2e envoi : la même réponse, pas une erreur. Même code, même `Location`, même corps, sans réexécuter la route | L'appli qui réessaie n'a pas reçu la 1re réponse : elle doit obtenir exactement ce qu'elle aurait reçu, sinon elle affiche un échec pour un paiement réussi. Vaut aussi pour les erreurs 4xx (un 402 rejoué reste un 402). | Répondre 409 « déjà payé » au réessai (l'appli croirait à un échec) |
| 4 | Pas de clé : 400 avec un message qui explique quoi envoyer | Un paiement sans clé ne peut pas être protégé contre le double débit : je préfère le refuser plutôt que débiter deux fois. | Accepter sans clé (retour au cas 4), 428 Precondition Required (réservé aux en-têtes conditionnels `If-Match`) |
| 4 | Même clé pour une autre requête (autre commande ou autre corps) : 422. Même clé encore en traitement : 409 | Une empreinte SHA-256 (méthode, chemin, corps) est rangée avec la clé : réutiliser une clé pour autre chose est une erreur du client, et la réponse d'une autre commande n'est jamais rejouée d'une autre commande. Le 409 protège contre deux envois simultanés. Codes repris du draft IETF. | Rejouer la réponse sans vérifier la requête (la commande B recevrait le reçu de A) |
| 4 | Erreur 5xx : la clé est libérée. Débit refusé (402) : la réponse est gardée, une nouvelle tentative demande une nouvelle clé | Un 5xx est la faute de l'API : le client doit pouvoir réessayer avec la même clé. Un refus de la banque est une réponse définitive pour cette tentative. | Garder les 5xx (le client resterait bloqué sur une panne passagère) |
| 4 | L'idempotence est un middleware (`src/idempotency.ts`) placé devant la route de paiement | La route de paiement ne change pas, et la même protection pourra s'appliquer à la création de commande. | Code d'idempotence écrit à l'intérieur de la route |

## Étape 4 — Preuve

`bash scripts/preuve-etape4.sh` (API lancée) envoie 3 fois le même paiement avec la même clé, puis une clé différente, puis sans clé. Résultat dans `preuves/etape4-paiement-idempotent.txt` :
- les 3 réponses sont identiques (201, même `Location`, même corps) ;
- un seul paiement en base pour la commande ;
- une clé différente sur une autre commande crée un nouveau paiement ;
- une clé différente sur la commande déjà payée renvoie 409, sans débit ;
- sans clé : 400 « Clé d'idempotence manquante ».

| 5 | Table `users` : `id`, `first_name`, `last_name`, `email`, `phone`, `password_hash` (scrypt salé), `created_at` | Il faut de quoi se connecter et contacter le client (bloc 2), mais ces champs n'ont rien à faire sur un écran public. Le mot de passe n'est jamais stocké en clair : scrypt avec un sel par mot de passe. | Mot de passe en clair ou en SHA-256 sans sel (cassé en quelques secondes avec une table précalculée) |
| 5 | Profil public = `id`, `firstName`, `memberSince`. Ne sortent jamais : `email`, `phone`, `password_hash`. `last_name` reste privé | C'est ce que l'écran affiche (comme la fiche du conducteur, cas 5). Tout ce qui est dans la réponse est lisible dans l'onglet Réseau du navigateur, même si le front ne l'affiche pas. Le nom de famille ne sert à aucun écran public, et prénom + nom + ville suffisent à retrouver quelqu'un. | Renvoyer la ligne entière et laisser le front filtrer (cas 5) |
| 5 | Deux barrières en liste blanche : la requête SQL ne lit que les colonnes publiques (`USER_PUBLIC_COLUMNS`), puis le DTO `toUserProfile` liste chaque champ qui sort | Une colonne ajoutée demain (ex. `iban`) n'est ni lue ni renvoyée tant que quelqu'un ne l'ajoute pas exprès aux deux listes. Le hash n'est même pas chargé en mémoire pour répondre. | Liste noire (`delete user.password_hash`) : une nouvelle colonne sort par défaut. `SELECT *` + DTO seul (une seule barrière) |
| 5 | Les autres routes ne renvoient que `userId`, jamais un objet utilisateur | Une commande n'a pas besoin des coordonnées du client pour s'afficher. Il n'y a donc aucun utilisateur complet dans les réponses de commande, de création ou de paiement. | Imbriquer l'utilisateur dans la commande (cas 10) |
| 5 | Contrat : `UserProfile` a `additionalProperties: false` | Le contrat dit noir sur blanc que la liste des champs est fermée : un champ en plus est une erreur, pas un ajout. | Schéma ouvert |

## Étape 5 — Preuve

`node scripts/preuve-etape5.mjs` (API lancée) affiche les colonnes de `users` et la ligne brute en base, à côté de la réponse de `GET /v1/users/{id}`. Il appelle ensuite toutes les routes avec cet utilisateur (liste, détail, création, paiement, 404, 422) et cherche dans chaque réponse son e-mail, son téléphone, son hash, son nom et tout nom de champ sensible. Résultat dans `preuves/etape5-profil-sans-fuite.txt` : aucune fuite.
Sabotage vérifié : avec `email` ajouté au DTO, le script signale la fuite et se termine en erreur (code 1).

| 6 | Comptage par adresse IP (`req.ip`, adresse de la connexion TCP), avec `trust proxy` désactivé | Pas d'authentification avant le bloc 2 : l'IP est le seul identifiant que le client ne choisit pas. Lire `X-Forwarded-For` sans proxy de confiance laisserait chacun changer d'identité à chaque requête. Limite connue (cas 6) : 800 étudiants derrière une seule IP partagent un seau. Au bloc 2, le comptage se fera par utilisateur ou par clé d'API, et l'IP restera un garde-fou large. | Par utilisateur ou clé d'API (n'existent pas encore), par `userId` du corps (le client l'invente) |
| 6 | Seau de jetons : rafale de 60 requêtes, puis 1 par seconde (60/min en moyenne). Valeurs réglables (`RATE_LIMIT_BURST`, `RATE_LIMIT_PER_SEC`) | Usage normal : ouvrir l'appli = liste + quelques détails ≈ 5 à 10 requêtes, puis environ 1 écran toutes les 2 à 3 s, soit 20 à 30 requêtes par minute. 60 en rafale laisse une marge x2 à x3 ; au-delà, c'est une boucle. Le seau absorbe les rafales sans laisser passer le double à la frontière de deux fenêtres. | Fenêtre fixe (120 requêtes possibles en 2 s autour du changement de minute), 1 000/min (n'arrête aucune boucle) |
| 6 | Le compteur est le tout premier middleware, avant la lecture du JSON et avant les routes | Une requête refusée ne coûte qu'un accès à une `Map` en mémoire : pas de lecture du corps, pas de requête SQL. Le contrôle doit coûter moins cher que ce qu'il protège. | Contrôle dans chaque route, ou après une lecture en base (le client qui s'emballe chargerait toujours la base) |
| 6 | Au-delà : 429 au format Problem Details, en-tête `Retry-After` (secondes avant le prochain jeton) et champ `retryAfterSeconds`. Chaque réponse porte `RateLimit-Limit` et `RateLimit-Remaining` | Le client sait quand réessayer au lieu de réessayer en boucle, ce qui aggraverait la surcharge. Les en-têtes `RateLimit-*` lui permettent de ralentir avant d'être bloqué. Même format que toutes les autres erreurs de l'API. | 503 (laisserait croire à une panne du serveur), 429 sans délai |
| 6 | Écrit moi-même (`src/rateLimit.ts`, environ 40 lignes), sous forme de fabrique `rateLimit({ capacity, refillPerSec, keyOf })` | Code court que je sais expliquer ligne à ligne. La fabrique servira telle quelle au bonus (limite par livreur, autre `keyOf`). | `express-rate-limit` (acceptable, mais fenêtre fixe par défaut et une dépendance de plus) |
| 6 | **Sur 3 serveurs** : mon compteur vit dans la mémoire de chaque processus. Derrière un répartiteur de charge, chaque serveur aurait son propre seau : un client pourrait faire jusqu'à 3 × 60 requêtes, et sa limite varierait selon le serveur qui répond. Il faut un compteur partagé : Redis, avec une mise à jour atomique (`INCR` + `EXPIRE`, ou un script Lua pour le seau de jetons), interrogé par les 3 serveurs. Autre option : limiter en amont, dans le répartiteur ou une passerelle d'API (nginx `limit_req`), où passe tout le trafic. | Un seul compteur, vu par tous : la limite reste la même quel que soit le nombre de serveurs. | Diviser la limite par 3 sur chaque serveur (faux si la charge est mal répartie), affinité de session par IP (un serveur qui tombe remet les compteurs à zéro) |

## Étape 6 — Preuve

`bash scripts/preuve-etape6.sh` lance sa propre API (port 3106) avec `DB_TRACE=1` : chaque requête SQL exécutée est écrite dans les logs. Résultat dans `preuves/etape6-limite-de-debit.txt` :
- boucle de 200 requêtes du client A (127.0.0.1) en environ 0,3 s : **60 × 200, 140 × 429** ;
- la 429 porte `Retry-After: 1` et le corps Problem Details ;
- pendant ce temps, le client B (127.0.0.2) reçoit 5 × 200 : il n'est pas bloqué ;
- après avoir attendu `Retry-After`, A est de nouveau servi ;
- **66 réponses 200 = 66 requêtes SQL exécutées** : les 140 réponses 429 n'ont touché aucune fois la base.

| 7 | Ajouts : un champ **facultatif** `promoCode` dans le corps de `POST /v1/restaurants/{id}/orders`, et trois champs **ajoutés** à toutes les commandes : `subtotalCents`, `discountCents`, `promoCode` | Chaque changement est classé (voir le tableau ci-dessous). Un champ facultatif en entrée et des champs en plus en sortie ne cassent rien : une appli installée n'envoie pas `promoCode` et ignore les champs qu'elle ne connaît pas (cas 7). | Rendre `promoCode` obligatoire, route séparée `POST /orders/{id}/promo` (un 2e appel, et une commande peut exister un instant au mauvais prix) |
| 7 | `totalCents` garde son nom et son sens : le montant à payer. Il vaut désormais `subtotalCents - discountCents` | Les 40 000 applis affichent `totalCents` comme « à payer » : il doit rester le bon montant, remise déduite. Le renommer (ex. `totalBeforeDiscount` / `amountDue`) casserait toutes les applis, comme `balance` → `availableBalance` dans le cas 7. | Renommer `totalCents`, ou lui garder le montant avant remise (les applis afficheraient un prix trop élevé) |
| 7 | **Pas de version 2** : tout part dans la v1, le contrat passe en `1.1.0`. La v1 reste la seule version | Aucun changement cassant, donc rien qui justifie une v2. Une v2 obligerait à maintenir deux versions pour rien. Elle sera nécessaire le jour où un champ doit être renommé, supprimé ou rendu obligatoire. La v1 restera alors servie, annoncée comme dépréciée avec une date de fin. | `/v2/...` pour un simple ajout |
| 7 | La remise est calculée **une seule fois**, à la création, et enregistrée dans la commande (`discount_cents`, `promo_code`). Le paiement débite `total_cents` tel quel | Une seule source de vérité : le paiement ne recalcule rien, donc la remise ne peut pas s'appliquer deux fois (cas 9 : 40,50 € au lieu de 45 €). Le prix payé reste le même si le code change ou expire après la commande. | Recalculer la remise au paiement |
| 7 | Montants en centimes entiers : -10 % = `floor(sous-total × 10 / 100)`. Remise fixe plafonnée au sous-total | Pas de flottant, donc pas d'erreur d'arrondi. L'arrondi au centime inférieur de la remise est en faveur de Miamzy et toujours le même. Le total ne peut jamais être négatif. | Calcul en euros décimaux, total négatif possible |
| 7 | Code inconnu, expiré ou mal formé : **422** sur le champ `promoCode`, et la commande n'est pas créée. `null` = pas de code. Casse ignorée (`miam5` = `MIAM5`) | Ignorer un code faux en silence ferait payer plein tarif un client qui croit avoir sa remise. Le 422 dit quel champ corriger, dans le même format que les autres erreurs de validation. | Créer la commande sans remise sans rien dire |
| 7 | Base : table `promo_codes` (`code`, `kind` percent/fixed, `value`, `expires_at`) + migration **additive** sur `orders` (`ALTER TABLE … ADD COLUMN discount_cents DEFAULT 0`, `promo_code`), faite au démarrage | Les commandes existantes restent valables : remise 0, aucun code, même total. Pas besoin de vider la base. Les codes de référence (`BIENVENUE10`, `MIAM5`, `NOEL2025` expiré) sont insérés au démarrage s'ils manquent. | Recréer la table `orders` (perte de données), stocker la remise uniquement dans les lignes |

### Étape 7 — Chaque changement, cassant ou non ?

| Changement | Cassant ? | Pourquoi |
|---|---|---|
| `promoCode` facultatif dans le corps de création | Non | Une appli qui ne l'envoie pas obtient exactement la même commande qu'avant |
| `subtotalCents`, `discountCents`, `promoCode` ajoutés aux réponses de commande | Non | Ajouter un champ ne gêne pas un client qui ne le lit pas |
| `totalCents` = montant remisé | Non | Même nom, même sens (« à payer »). Sans code, même valeur qu'avant |
| Nouvelle erreur 422 sur `promoCode` | Non | Ne peut arriver qu'à un client qui envoie `promoCode`, donc un client récent |
| Nouvelle table et nouvelles colonnes en base | Non | Invisible pour les clients, et les anciennes lignes restent valides |

## Étape 7 — Preuve

`bash scripts/preuve-etape7.sh` (API lancée). Résultat dans `preuves/etape7-codes-promo.txt` :
- même panier sans code : `totalCents` 2 400 ; avec `BIENVENUE10` : `subtotalCents` 2 400, `discountCents` 240, `totalCents` **2 160** ; avec `MIAM5` : **1 900** ;
- code inconnu, expiré ou mal formé : 422 sur `promoCode` ;
- le paiement de la commande remisée débite **2 160**, une seule remise ;
- avant de toucher au code, j'ai enregistré les réponses de 4 appels. Après le changement, sur une base de départ identique, **tous les champs d'avant sont présents, avec les mêmes valeurs**. Seuls 3 champs sont ajoutés.

| 8 | Lanceur de tests intégré à Node (`node:test`) avec `tsx`, sans nouvelle dépendance. Une seule commande : `npm test` | Rien à installer de plus, et il est suffisant pour 9 tests. Chaque fichier tourne dans son propre processus, donc la limite de débit basse du fichier `rate-limit.test.ts` ne gêne pas les autres. | Jest ou Vitest (dépendance et configuration en plus pour le même résultat), Supertest (un petit client `node:http` suffit, et il peut choisir l'adresse source pour simuler deux clients) |
| 8 | Les tests démarrent la vraie application sur une base SQLite **en mémoire** (`DB_PATH=:memory:`), remplie par le vrai script de seed | Les tests portent sur le vrai code (middlewares, ordre, base), pas des simulations. La base en mémoire est neuve et identique à chaque lancement : aucun test ne dépend d'un autre ni de l'état de `miamzy.db`. | Tester sur `miamzy.db` (des tests qui salissent la base de dev et changent de résultat selon son état), simuler la base avec des mocks (le double débit ne serait plus visible en base) |
| 8 | Les 6 tests demandés, plus 3 : double paiement, paiement sans clé, liste plafonnée, profil sans fuite, 404, erreurs 400/422, création 201, code promo, limite de débit | Chaque test vérifie une protection qu'un développeur pressé pourrait casser un vendredi à 18 h. Les 4 imposés par le sujet sont couverts, plus les 3 bugs les plus chers des cas de la partie 1 : prix fourni par le client, double remise (cas 9), compteur placé après la base (cas 6). | Tester chaque route sur son seul code 200 : le test du cas 9, vert pendant deux mois |
| 8 | Chaque test vérifie une **valeur métier**, pas seulement un code : nombre de lignes dans `payments`, montant débité, nombre d'éléments, absence des **valeurs** secrètes dans le texte des réponses, nombre de requêtes SQL exécutées | Un test qui ne regarde que le statut reste vert quand le résultat est faux (cas 9). Chercher les valeurs plutôt que les noms de champs attrape aussi une fuite renommée (ex. `contact` contenant l'e-mail). | `expect(res.status).toBe(200)` seul |
| 8 | Un espion sur `db.prepare` enregistre les requêtes SQL pendant les tests | Il prouve deux choses invisibles dans la réponse HTTP : la liste ne lit que la page (`LIMIT`), et un 429 n'exécute aucune requête SQL. | Mesurer des durées (fragile et lent) |
| 8 | **Sabotage outillé** : `npm run test:sabotage` retire chaque protection, une par une, dans une copie temporaire du projet, puis lance les tests. 10 sabotages, 10 détectés | Un test qui ne peut pas échouer ne sert à rien : le sabotage est la seule façon de le vérifier. L'outil est rejouable à la démo, et il échoue si le code a bougé et qu'un sabotage ne s'applique plus. | Saboter à la main dans le vrai code (risque d'oublier de remettre la protection) |

### Étape 8 — Sabotages et test qui passe au rouge

| Sabotage (`node scripts/sabotage.mjs <nom>`) | Ce qui est retiré | Test rouge |
|---|---|---|
| `idempotence` | middleware `Idempotency-Key` sur le paiement | double paiement, paiement sans clé |
| `plafond` | `Math.min(limit, 100)` | liste plafonnée |
| `tout-lire` | `LIMIT` en SQL, découpage en mémoire (cas 3) | liste plafonnée |
| `fuite` | e-mail ajouté aux colonnes lues et au profil (`contact`) | profil sans fuite |
| `select-etoile` | profil = ligne brute de la base, sans DTO (cas 5) | profil sans fuite |
| `404` | vérification « commande introuvable » | 404 |
| `json-500` | rattrapage du JSON illisible | erreurs 400 / 422 |
| `prix-client` | total calculé par le serveur | création |
| `double-remise` | remise appliquée une 2e fois au paiement (cas 9) | code promo |
| `compteur-apres` | compteur placé après un accès à la base | limite de débit |
| `livreur-sans-limite` | limite par livreur (étape 9) | téléphone qui envoie trop de positions |

Le premier sabotage `fuite` n'ajoutait l'e-mail qu'au DTO, et **aucun test n'est passé au rouge** : la requête du profil ne lit que les colonnes publiques (étape 5), donc l'e-mail n'était même pas chargé. La seconde barrière a joué son rôle. Le sabotage retenu casse les deux barrières à la fois, comme le ferait quelqu'un qui veut vraiment afficher l'e-mail.

## Étape 8 — Preuve

- `preuves/etape8-tests-verts.txt` : `npm test`, 11 tests verts (9 pour les étapes 1 à 8, 2 pour le bonus), en environ 1 s.
- `preuves/etape8-sabotage.txt` : `npm run test:sabotage`, 11 sabotages sur 11 détectés, avec le test rouge et la raison pour chacun.

| 9 | Ressource `/v1/couriers/{id}/location` : **une** position courante par livreur. Le livreur fait `PUT`, le client fait `GET` | La position est un état du livreur, pas une suite d'événements à créer : elle est **remplacée**. `PUT` est idempotent : un envoi répété après une coupure réseau ne crée rien de plus. Réponse 201 + `Location` à la première position, 200 ensuite. | `POST /couriers/{id}/locations` (une ressource créée toutes les 5 s pour rien), `PATCH` (`lat` et `lng` sont toujours remplacés ensemble) |
| 9 | Seule **la dernière position** est gardée (`courier_locations`, une ligne par livreur, `INSERT … ON CONFLICT DO UPDATE`) | Une position toutes les 5 s fait environ 5 700 lignes par livreur et par jour, et aucun écran ne s'en sert. C'est aussi une donnée personnelle de localisation : moins il y en a en base, moins il y a de risque d'en perdre (RGPD, minimisation). La table ne grossit pas, et l'écriture reste rapide. | Tout historiser (table qui grossit sans fin, données personnelles inutiles). Si un jour il faut un trajet, il sera gardé par livraison, avec une durée de conservation |
| 9 | Limite **par livreur** (clé = `courier:{id}`) : rafale de 3, puis 0,4 par seconde (1 toutes les 2,5 s). La même fabrique `rateLimit()` qu'à l'étape 6 | Usage normal : 1 position toutes les 5 s (0,2/s). J'autorise le double, et une rafale de 3 pour les positions renvoyées en retard après un tunnel. Un téléphone qui boucle à 50/s est freiné dès la 4e position. Chaque livreur a son propre seau : les autres ne sont pas touchés. | Compter seulement par IP (un livreur qui bugue bloquerait ceux qui partagent son IP), une limite large de 10/s (1 téléphone bugué = 50 écritures par seconde en base) |
| 9 | Le compteur du livreur passe avant la route : une position refusée n'écrit rien | Le téléphone bugué ne doit pas charger la base. Mesuré : autant d'écritures SQL que de positions acceptées. | Écrire puis compter |
| 9 | Coordonnées en `REAL` (degrés décimaux WGS 84), arrondies à 6 décimales (environ 11 cm). `lat` dans [-90, 90] et `lng` dans [-180, 180], sinon 422 | Contrairement aux prix, une position tolère l'imprécision d'un nombre à virgule. 6 décimales suffisent largement pour une livraison. Un GPS qui renvoie n'importe quoi est refusé avec le champ fautif. | Entiers en micro-degrés (plus lourd à lire pour le front, sans gain ici) |
| 9 | Le DTO de position renvoie `courierId`, `firstName`, `lat`, `lng`, `updatedAt`. Le téléphone du livreur ne sort jamais | Même règle qu'à l'étape 5 : le client a besoin de « Samir arrive », pas du numéro personnel du livreur. | Renvoyer la ligne `couriers` entière |

**Limites connues de l'étape 9 (sans authentification) :**
- n'importe qui peut envoyer la position de n'importe quel livreur. Au bloc 2, l'identifiant viendra du jeton du livreur, et non plus de l'URL ;
- n'importe quel client peut lire la position de n'importe quel livreur. Au bloc 2, seul le client de la commande en cours la verra ;
- la limite par IP de l'étape 6 (1 par seconde) s'applique aussi aux livreurs. Derrière le NAT d'un opérateur mobile, des dizaines de livreurs peuvent partager une IP : à 0,2/s chacun, dès 5 à 6 livreurs, la limite est dépassée et les livreurs normaux seraient bloqués. Dans la démonstration, chaque livreur a sa propre adresse. Une fois les livreurs authentifiés, la limite par livreur devient la protection principale, et la limite par IP sera relevée pour eux.

## Étape 9 — Preuve

`bash scripts/preuve-etape9.sh` lance sa propre API sur une base temporaire, avec deux livreurs simulés. Résultat dans `preuves/etape9-position-livreurs.txt` :
- livreur 1 (téléphone qui bugue, 50 positions/s pendant 5 s, 250 envois) : **4 acceptées, 246 × 429**. 61 viennent de la limite du livreur, 185 de la limite de l'adresse IP, qui s'ajoute ;
- livreur 2 (normal), pendant ce temps : **3 envois, 3 acceptés**, en quelques millisecondes : il n'est pas ralenti ;
- un client lit les deux positions (200), sans le téléphone du livreur ;
- **7 positions acceptées = 7 écritures SQL**, et 2 lignes en base (une par livreur).

Tests : `test/couriers.test.ts` (2 tests). Sabotage `livreur-sans-limite` détecté.

## Étapes 1 à 3 — Preuves

`bash scripts/preuve-etapes1-3.sh` lance sa propre API sur une base temporaire et produit :
- `preuves/etape1-cinq-routes.txt` :
  - la base contient 20 restaurants et 5 000 commandes ;
  - les 5 routes répondent selon le contrat ;
  - la création renvoie `201 Created` avec `Location: /v1/orders/5001`.
- `preuves/etape2-erreurs.txt` :
  - les trois erreurs demandées (404 commande inexistante, 422 panier vide, 400 JSON illisible) et deux autres (400 identifiant mal formé, 404 route inconnue) ;
  - toutes ont **exactement les mêmes clés** : `type, title, status, detail, instance` (+ `errors` pour le 422).
- `preuves/etape3-pagination.txt` :
  - sans paramètre, une page de 20 ;
  - la page suivante via `nextCursor` ;
  - **`limit=100000` → 100 commandes** ;
  - la requête réellement exécutée : `SELECT * FROM orders WHERE id > 0.0 ORDER BY id LIMIT 101.0`, avec son plan (`SEARCH orders USING INTEGER PRIMARY KEY`) ;
  - `limit=-5` et un curseur falsifié → 400.

## Étape 2 — Toutes les façons dont mes routes peuvent échouer

| **N°** | **Situation** | **Route(s)** | **Code** | **Pourquoi ce code** |
|---|---|---|---|---|
| 1 | Identifiant non numérique (`/orders/abc`) ou négatif | toutes les routes avec `{id}` | 400 | La requête est mal formée |
| 2 | Commande, utilisateur ou restaurant inexistant dans l'URL | `GET /orders/{id}`, `GET /users/{id}`, `POST /restaurants/{id}/orders`, `POST /orders/{id}/payments` | 404 | La ressource visée n'existe pas |
| 3 | Route inconnue (`/getOrders`) | toutes | 404 | Aucune ressource à cette adresse |
| 4 | JSON illisible | routes POST | 400 | Le corps ne peut pas être lu : jamais un 500 |
| 5 | Corps qui n'est pas un objet (tableau, texte) | `POST /restaurants/{id}/orders` | 400 | Mal formé |
| 6 | Panier vide, quantité hors 1–50, plat en double, `userId` manquant | `POST /restaurants/{id}/orders` | 422 | Le JSON est lisible mais ne respecte pas les règles. La liste `errors` dit quel champ corriger |
| 7 | Plat qui n'est pas au menu du restaurant, utilisateur du corps inexistant | `POST /restaurants/{id}/orders` | 422 | Référence invalide dans le corps (l'URL, elle, est correcte) |
| 8 | `limit` négatif ou non numérique, `cursor` falsifié | `GET /orders` | 400 | Paramètre mal formé |
| 9 | Commande déjà payée | `POST /orders/{id}/payments` | 409 | Conflit avec l'état actuel de la ressource |
| 10 | Débit refusé par la banque | `POST /orders/{id}/payments` | 402 | Le paiement est requis mais n'a pas abouti |
| 11 | Corps de plus de 100 ko | routes POST | 413 | Trop volumineux |
| 12 | Bug ou base indisponible | toutes | 500 | Seul cas où c'est la faute de l'API |
| 13 | En-tête `Idempotency-Key` absent ou mal formé | `POST /orders/{id}/payments` | 400 | Sans clé, impossible de garantir un seul débit (étape 4) |
| 14 | Même clé utilisée pour une autre commande ou un autre corps | `POST /orders/{id}/payments` | 422 | La clé est valide mais réutilisée à tort |
| 15 | Même clé envoyée pendant que la 1re requête est en traitement | `POST /orders/{id}/payments` | 409 | Conflit : réessayer plus tard avec la même clé |
| 16 | Limite de débit dépassée (plus de 60 requêtes en rafale, puis plus de 1 par seconde) | toutes | 429 | Le client va trop vite : il doit attendre `Retry-After` secondes |
| 17 | Code promo inconnu, expiré ou mal formé | `POST /restaurants/{id}/orders` | 422 | Le corps est lisible mais le code ne peut pas s'appliquer : `errors` désigne `promoCode` |
| 18 | Position hors limites ou absente | `PUT /couriers/{id}/location` | 422 | `errors` désigne `lat` ou `lng` |
| 19 | Livreur inconnu, ou aucune position encore envoyée | `PUT` et `GET /couriers/{id}/location` | 404 | `type` distingue `not-found` (livreur) et `location-unknown` (pas encore de position) |

---

# Journal de décisions, bloc 2 — Groupe : Rosier Kirill

Bibliothèques ajoutées : `jose` (JWT, sans dépendance native) et `argon2` (hachage des mots de passe, binaire précompilé pour Windows, Linux et macOS).

## Étape 1 — Comptes et rôles

- **Ce qu'on a décidé :** trois rôles portés par la colonne `users.role` (`client`, `courier`, `admin`), plus un quatrième qui n'est pas un compte : `partner` (jeton limité, étapes 10 et 12). Un compte livreur est relié à sa fiche livreur par `users.courier_id`. Mots de passe hachés avec **Argon2id** (64 Mo de mémoire, 3 passes, 4 fils ; sel aléatoire unique par compte ; sel et paramètres rangés dans le hash : `$argon2id$v=19$m=65536,t=3,p=4$<sel>$<hash>`, exactement la forme montrée dans le cours). Vérification par `argon2.verify`, en temps constant. L'inscription (`POST /v1/auth/register`) lit 5 champs nommés et écrit **toujours** `role = 'client'`. Mot de passe : 12 à 128 caractères.
- **Pourquoi pas SHA-256 :** SHA-256 est conçu pour être **rapide** : un GPU en calcule des milliards par seconde, une table volée se casse en quelques heures (et sans sel, deux comptes au même mot de passe ont le même hash, et les tables précalculées marchent). Argon2id est lent **et** gourmand en mémoire exprès (64 Mo et ≈ 80 ms par essai) : quelques dizaines d'essais par seconde et par cœur, et les GPU perdent leur avantage (la mémoire leur manque). C'est la fonction que le cours recommande (« bcrypt ou Argon2 ») et le premier choix de l'OWASP. Préféré à bcrypt parce que bcrypt ignore tout ce qui dépasse 72 octets et ne coûte pas de mémoire.
- **Qui crée un admin :** **personne via l'API.** Aucune route ne crée un admin ni ne change un rôle. L'admin est créé par le script de seed (en production : une commande lancée sur le serveur par quelqu'un qui y a accès). Une route « promouvoir un utilisateur » serait la cible n° 1 d'un attaquant ; on la créera le jour où il y en aura besoin, réservée à l'admin et journalisée.
- **Ce qu'on a écarté, et pourquoi :** SHA-256 ou MD5 (trop rapides, et MD5 est cassé) ; bcrypt (limite de 72 octets, pas de coût mémoire) ; scrypt de `node:crypto` (sûr aussi, mais le cours et l'OWASP placent Argon2id en premier) ; un champ `role` accepté à l'inscription « s'il vaut client » (on ne lit simplement pas le champ) ; un booléen `isAdmin` (ne permet pas le rôle livreur).

### Tableau des rôles et des droits

| Route | Sans jeton | Client | Livreur | Admin | Partenaire (jeton limité) |
|---|---|---|---|---|---|
| `POST /auth/register`, `POST /auth/login` | ✅ | ✅ | ✅ | ✅ | ✅ |
| `GET /restaurants?q=` (recherche) | ✅ | ✅ | ✅ | ✅ | ✅ |
| `GET /orders` | 401 | ses commandes | celles qu'il livre | toutes | celles de son accord (un restaurant, ou un client), sans `userId` |
| `GET /orders/{id}` | 401 | la sienne, sinon 404 | une qu'il livre, sinon 404 | toutes | dans son accord, sinon 404 |
| `POST /restaurants/{id}/orders` | 401 | ✅ (pour lui-même) | 403 | 403 | 403 |
| `POST /orders/{id}/payments` | 401 | la sienne, sinon 404 | 403 | 403 | 403 |
| `PATCH /orders/{id}` (`paid` → `delivered`) | 401 | 403 | une qu'il livre, sinon 404 | ✅ | 403 |
| `GET /users/{id}` | 401 | le sien, sinon 404 | le sien, sinon 404 | tous | 403 |
| `GET` / `PATCH /me` | 401 | ✅ | ✅ | ✅ | 403 |
| `PUT /couriers/{id}/location` | 401 | 403 | la sienne, sinon 403 | 403 | 403 |
| `GET /couriers/{id}/location` | 401 | si ce livreur lui livre une commande payée, sinon 404 | la sienne | ✅ | 403 |
| `GET /admin/orders` | 401 | 403 | 403 | ✅ | 403 |
| `POST`, `GET`, `DELETE /admin/partner-tokens` | 401 | 403 | 403 | ✅ | 403 |
| `GET /restaurants/{id}/orders` | 401 | 403 | 403 | ✅ | son restaurant, sinon 403 |
| `GET`, `DELETE /me/grants` (bonus) | 401 | ses accords | 403 | 403 | 403 |

Le jeu de données (`npm run seed`) : 300 clients (id 1 à 300), 1 admin (`admin@miamzy.fr`, id 301), 30 livreurs (`livreur1@miamzy.fr` … `livreur30@miamzy.fr`, id 302 à 331). Mots de passe dans `.env`.

## Étape 2 — Une connexion qui rend un jeton

- **Ce qu'on a décidé :** `POST /v1/auth/login` → `200 { accessToken, tokenType: "Bearer", expiresIn: 900 }`. Le jeton contient **seulement** : `sub` (id), `role`, `cid` (id du livreur, pour les livreurs), `typ`, `iss`, `aud`, `iat`, `exp`, `jti`. Signature **HS256** avec une clé de 64 caractères aléatoires (`JWT_SECRET`). Durée de vie : **15 min**, réglable par `JWT_TTL_SECONDS` mais plafonnée à 900 dans le code. Expiré : `401 token-expired`, avec un message qui dit de se reconnecter. Mauvais identifiants : `401 invalid-credentials`, « E-mail ou mot de passe incorrect. », que le compte existe ou non, et en **même durée** (Argon2id est calculé sur un hash factice si l'e-mail est inconnu).
- **Pourquoi :** le contenu d'un JWT est **lisible par tous** (base64, pas du chiffrement) : il ne contient rien de personnel (ni e-mail, ni nom, ni mot de passe, ni hash). HS256 : une seule application émet et vérifie les jetons, une clé symétrique suffit, et c'est l'algorithme le plus simple à bien configurer. 15 min : un jeton volé ne sert pas longtemps. Le refus d'un jeton expiré a son propre `type` pour que l'appli sache qu'il faut reconnecter (et ne croie pas à un bug).
- **Ce qu'on a écarté, et pourquoi :** RS256 / ES256 (utiles quand d'autres services doivent vérifier nos jetons sans pouvoir en émettre : pas le cas ici) ; un jeton d'un jour ou « sans expiration » (cas 3) ; mettre l'e-mail dans le jeton ; un jeton de renouvellement (*refresh token*) : utile en production pour ne pas redemander le mot de passe toutes les 15 min, mais hors du périmètre demandé — il serait stocké en base, à usage unique, révocable.

## Étape 3 — Un jeton qu'on ne peut pas modifier

- **Ce qu'on a décidé :** la ligne qui vérifie est dans `src/auth/tokens.ts` :
  `jwtVerify(token, jwtSecret(), { algorithms: ["HS256"], issuer: "miamzy-api", audience: "miamzy" })`. On ne lit **jamais** le contenu d'un jeton avant cette ligne. Un jeton `alg: none` est refusé (algorithme absent de la liste) ; un jeton modifié ou signé avec une autre clé a une signature fausse : 401 `invalid-token`, sans dire laquelle des vérifications a échoué. Ensuite, le contenu est contrôlé : `typ` connu, `sub` numérique, `role` dans la liste.
- **Pourquoi :** c'est exactement l'incident 3 du cours et le cas 3 : un `decode` à la place d'un `verify` transforme n'importe quel membre en coach. Imposer l'algorithme ferme aussi l'attaque par confusion d'algorithme (`alg: none`, ou HS256 signé avec une clé publique RS256).
- **Ce qu'on a écarté, et pourquoi :** décoder d'abord pour lire `alg` et choisir la vérification selon le jeton (c'est l'attaquant qui choisirait) ; écrire notre propre vérification HMAC (une bibliothèque éprouvée, `jose`, sans dépendance).

## Étape 4 — Chacun ses commandes

- **Ce qu'on a décidé :** l'identité vient **uniquement** du jeton vérifié (`req.auth`). Une seule fonction, `orderScope(auth)` dans `src/routes.ts`, dit quelles commandes l'appelant peut voir : client → `user_id = ?`, livreur → `courier_id = ?`, admin → toutes, partenaire → son restaurant ou son client. Ce filtre est **dans la requête SQL** de la liste, de la lecture et du changement de statut. Paiement : `WHERE id = ? AND user_id = ?`. Création de commande : l'acheteur est l'utilisateur du jeton, un `userId` envoyé dans le corps est ignoré. La clé d'idempotence est rangée **par compte** (`user:<id>:<clé>`) : une clé volée ne rejoue pas le reçu d'un autre.
- **404 ou 403 :** **404** pour la commande, le profil ou le paiement d'un autre, **avec le même message que pour un id inexistant**. Un 403 dirait « cette commande existe, mais pas à toi » : en faisant défiler les id, l'attaquant cartographierait les commandes. Le 404 ne lui apprend rien. Le 403 reste utilisé quand la ressource n'est pas un secret : une route admin (connue de tous), ou un restaurant (public, la recherche les liste).
- **Ce qu'on a écarté, et pourquoi :** lire la commande puis comparer `order.user_id` dans le code (ça marche, mais un oubli sur une nouvelle route et la faille revient ; le filtre SQL est écrit une fois) ; des id aléatoires (UUID) à la place des entiers (rend la devinette difficile mais ne remplace pas le contrôle : un id qui fuite dans un lien partagé suffirait) ; 403 pour la commande d'un autre.

## Étape 5 — Des routes réservées

- **Ce qu'on a décidé :** **refus par défaut**, à trois niveaux.
  1. `src/app.ts` monte les **6 routes publiques** (inscription, connexion, recherche, 3 routes OAuth), **puis** `authenticate` sur tout `/v1`. Toute route montée après exige un jeton valide, y compris une route ajoutée demain par quelqu'un qui n'y pense pas. La liste `PUBLIC_ROUTES` les nomme.
  2. Les routes protégées sont déclarées avec `secureRouter()` (`src/auth/guard.ts`) : `routes.get(chemin, [rôles], handler)`. La liste des rôles est **obligatoire** (le type TypeScript l'exige, et une liste vide fait planter le démarrage). Un rôle absent → 403.
  3. Un test (`[étape 5] refus par défaut`) parcourt **toutes** les routes de l'application et échoue si une route est publique sans être dans `PUBLIC_ROUTES`, ou protégée sans liste de rôles.

  Routes réservées : `/admin/*` à l'admin ; `PATCH /orders/{id}` (passer à `delivered`) au livreur de la commande et à l'admin ; `PUT /couriers/{id}/location` au livreur lui-même. Transitions de statut permises : `paid → delivered` seulement (`pending → paid` se fait uniquement par le paiement) ; une autre transition → 409.
- **Pourquoi :** le cas 5 montre que la règle doit être dans l'API, et l'astuce de l'étape le dit : une route sans règle doit être fermée. Avec ces trois niveaux, oublier la sécurité demande un effort.
- **Ce qu'on a écarté, et pourquoi :** `verifierJeton` ajouté à la main route par route (c'est l'oubli du cas 5) ; un contrôle de rôle seulement dans le front ; un tableau central « route → rôles » séparé des routes (il se désynchronise du code).

## Étape 6 — Une connexion qu'on ne peut pas forcer

- **Ce qu'on a décidé :** **les deux** compteurs (`src/auth/loginLimiter.ts`), sur une fenêtre de 15 min :
  - **par compte** : 5 échecs → compte bloqué **15 min** ;
  - **par adresse IP** : 30 échecs (tous comptes confondus) → IP bloquée 15 min.

  Le blocage est vérifié **avant** le mot de passe : pendant le blocage, même le bon mot de passe reçoit `429` + `Retry-After` (sinon l'attaquant saurait qu'il a trouvé). Une connexion réussie remet le compteur du compte à zéro. Chaque échec est journalisé (`[auth] échec de connexion compte=lu***@exemple.fr ip=… échecs_compte=3 échecs_ip=5`), **jamais le mot de passe tenté** (c'est souvent le vrai mot de passe avec une faute de frappe, ou celui d'un autre site), et l'e-mail masqué. Réglable par `LOGIN_MAX_FAILURES`, `LOGIN_IP_MAX_FAILURES`, `LOGIN_LOCK_SECONDS`.
- **Pourquoi les deux :** par IP seulement, l'attaquant change d'adresse (un botnet en a des milliers) et continue sur le même compte. Par compte seulement, il essaie « Azerty123 » une fois sur 10 000 comptes (*password spraying*) sans jamais atteindre 5 échecs sur un compte. Le risque du blocage par compte : un attaquant peut **bloquer** un client exprès (déni de service ciblé). On l'accepte parce que le blocage est court (15 min) et que l'utilisateur peut réinitialiser son mot de passe ; en production on remplacerait le blocage dur par un délai croissant ou un CAPTCHA après 3 échecs.
- **La limite du TP 1 suffit-elle :** **non.** Elle autorise 60 requêtes en rafale puis 1 par seconde par IP : 86 400 essais par jour et par adresse, et elle compte toutes les requêtes, pas les échecs. Elle protège le serveur ; il faut une limite qui protège **le compte**.
- **Les quatre protections du cours :** limiter les essais (fait, par compte ET par IP), bien stocker les mots de passe (Argon2id), surveiller (chaque échec et chaque tentative pendant un blocage est journalisé, prêt à alimenter une alerte), et le **second facteur** : pas fait dans ce TP (hors des résultats attendus) ; ce serait la prochaine étape, avec un code TOTP d'une appli d'authentification plutôt qu'un SMS (le maillon faible selon le cours).
- **Ce qu'on a écarté, et pourquoi :** blocage définitif jusqu'à intervention d'un admin (déni de service trop facile, le cours le déconseille) ; journaliser l'e-mail en clair (une liste d'e-mails valides dans les logs) ; stocker les compteurs en base (un seul serveur ici ; à plusieurs serveurs : Redis, comme au bloc 1).

## Étape 7 — Des champs et des valeurs vérifiés

- **Ce qu'on a décidé :** pour chaque route d'écriture, une liste blanche des champs lus ; tout le reste est **ignoré**. Les valeurs sont contrôlées côté serveur.

| Route | Champs acceptés | Valeurs permises | Calculé par le serveur, jamais reçu |
|---|---|---|---|
| `POST /auth/register` | `email`, `password`, `firstName`, `lastName`, `phone` | e-mail valide et unique ; mot de passe 12-128 ; noms 1-50 lettres ; téléphone 6-20 chiffres | `role` (= client), `id`, `created_at`, `password_hash` |
| `PATCH /me` | `firstName`, `lastName`, `phone` | mêmes règles ; au moins un champ | `role`, `email`, `id` (non modifiables ici) |
| `POST /restaurants/{id}/orders` | `items[].menuItemId`, `items[].quantity`, `promoCode` | plat au menu de CE restaurant, quantité entière 1-50, pas de doublon ; code 1-32 lettres/chiffres, existant, non expiré | `userId` (jeton), prix unitaires (menu), `totalCents`, `discountCents`, `status` (= pending) |
| `PATCH /orders/{id}` | `status` | `pending`, `paid`, `delivered` (sinon 422) ; transition `paid → delivered` seulement (sinon 409) | tout le reste |
| `PUT /couriers/{id}/location` | `lat`, `lng` | nombres, -90..90 et -180..180 | `updated_at` |
| `POST /admin/partner-tokens` | `partnerName`, `restaurantId` | 2-60 caractères ; restaurant existant | `scope` (= orders:read), dates, `id` |

- **Pourquoi :** le cas 6 : la liste déroulante n'empêche rien, le client envoie ce qu'il veut. Le contrat du TP 1 (`openapi.yaml`) décrivait déjà ces champs. « Ignorer les champs inconnus » garde la compatibilité (un client du TP 1 qui envoie encore `userId` continue de marcher) ; les champs sensibles ne sont simplement jamais lus. Pour `PATCH /me`, les noms de colonnes SQL viennent de la liste blanche `EDITABLE`, jamais du corps.
- **Ce qu'on a écarté, et pourquoi :** `{ ...req.body }` (assignation de masse) ; refuser en 422 tout champ inconnu (plus strict, mais casse les clients du TP 1 qui envoient encore `userId`, sans protéger mieux) ; une liste noire (`delete body.role`) : un champ ajouté demain passerait.

## Étape 8 — Une recherche sans injection

- **Ce qu'on a décidé :** `GET /v1/restaurants?q=piz`, **publique** (comme le catalogue du cas 7). La requête :
  `db.prepare("SELECT id, name, city FROM restaurants WHERE name LIKE ? ESCAPE '\\' ORDER BY name, id LIMIT ?").all(pattern, 50)`. Le texte reçu part en **paramètre** ; `%` et `_` sont échappés (taper `%` cherche le caractère `%`, pas « tout ») ; 100 caractères au plus ; 50 résultats au plus. `?q=' OR '1'='1` cherche ce texte littéral dans les noms : 0 résultat.
- **SQL brut dans le projet :** pas d'ORM, tout est en SQL avec better-sqlite3 et des `?`. Les seuls `${…}` dans du SQL sont des **constantes du code** : listes de colonnes (`USER_PUBLIC_COLUMNS`, `ACCOUNT_COLUMNS`), le filtre `scope.where` (fragment fixe choisi selon le rôle), `set` (noms de colonnes de la liste blanche `EDITABLE`) et un nom de table écrit en dur dans le seed. Le test `[étape 8]` lit le code source et échoue si une autre interpolation (ou une concaténation) apparaît dans un `prepare()` / `exec()`.
- **Ce qu'on a écarté, et pourquoi :** échapper les quotes à la main (on oublie toujours un cas) ; un ORM pour cette seule route (le SQL paramétré suffit, et un ORM n'aurait pas protégé un `raw`) ; la recherche plein texte FTS5 (utile à grande échelle, pas pour 20 restaurants).

## Étape 9 — Aucun secret dans le code

- **Nos secrets :** `JWT_SECRET` (clé de signature), `ADMIN_PASSWORD` et `DEMO_PASSWORD` (comptes de démo), `OAUTH_CLIENT_SECRET` (secret de StatResto, bonus). **Mot de passe de la base :** aucun — SQLite est un fichier local (`DB_PATH`), protégé par les droits du système. Avec PostgreSQL, il irait dans `DATABASE_URL`, dans `.env`.
- **Où ils vivent :** dans `.env` (ignoré par Git), ou dans les variables d'environnement du serveur en production. `src/config.ts` les lit, refuse de démarrer s'il en manque un, et refuse une clé de signature de moins de 32 caractères. `.env.example` (versionné) liste les noms, sans valeurs. **Un nouveau membre** lance `npm run setup` : le script génère son propre `.env` avec des valeurs aléatoires (`crypto.randomBytes` : 64 caractères pour la clé). Personne ne s'échange de secret par message ; en production, ils sont saisis une fois dans le gestionnaire de secrets de l'hébergeur. Les tests génèrent leurs propres secrets à chaque lancement.
- **L'historique :** le seed du TP 1 contenait en dur le mot de passe de démo de tous les comptes (`hash("motdepasse")`, commit `9572e70`). Ce n'est pas une clé, mais c'est un mot de passe dans l'historique : on ne l'efface pas, on le **change**. Le seed lit désormais `DEMO_PASSWORD` dans `.env`, et « motdepasse » n'ouvre plus aucun compte (preuve : connexion → 401). Aucun autre secret dans l'historique (voir `preuves/bloc2/etape09-aucun-secret.txt`).
- **Ce qu'on a écarté, et pourquoi :** une valeur par défaut dans le code « pour le développement » (`process.env.JWT_SECRET ?? "dev-secret"` : elle finit toujours en production) ; réécrire l'historique Git (inutile puisque la valeur est changée, et cela casserait les clones) ; un `.env` commité « parce que le dépôt est privé » (il peut devenir public demain).

## Étape 10 — Un jeton partenaire en lecture seule

- **Ce qu'on a décidé :** l'admin émet un jeton par `POST /v1/admin/partner-tokens { partnerName, restaurantId }`. Un **accord** est rangé dans la table `grants` (partenaire, restaurant, `scope = orders:read`, expiration 30 jours, `revoked_at`). Le jeton dit ce qu'il autorise : `typ: "grant"`, `scope: "orders:read"`, et l'id de l'accord en `jti` ; le rôle `partner`, le restaurant et l'état de l'accord sont **relus en base à chaque appel**. Le droit est vérifié à deux endroits : la liste de rôles de chaque route (`partner` n'apparaît que sur 3 routes de lecture ; création et paiement → 403), puis le filtre `orderScope` (les commandes de SON restaurant ; un autre restaurant → 403). Le partenaire ne reçoit **pas** `userId` : une appli de statistiques n'a pas besoin de savoir qui a commandé (minimisation, cas 4).
- **Retirer l'accès :** `DELETE /v1/admin/partner-tokens/{id}` remplit `revoked_at` : ce jeton est refusé (401) dès la requête suivante, les autres partenaires ne sont pas touchés, la clé de signature ne change pas.
- **Pourquoi :** c'est la leçon du cas 4 : un jeton limité à qui, à quoi, pour combien de temps, et révocable un par un. Un JWT seul n'est pas révocable avant son expiration ; pour un accès long (30 jours) donné à un tiers, la vérification en base vaut sa requête SQL.
- **Ce qu'on a écarté, et pourquoi :** une clé d'API unique et éternelle (cas 4) ; mettre le rôle et le restaurant dans le jeton sans vérification en base (non révocable) ; changer `JWT_SECRET` pour couper un partenaire (déconnecte tout le monde) ; 404 pour un autre restaurant (les restaurants sont publics, 403 est plus clair).

## Étape 11 — Les tests de sécurité

- **Ce qu'on a décidé :** `test/security.test.ts`, **15 tests** qui rejouent chacun une attaque et vérifient le refus **et** l'absence de modification en base : rôle forcé à l'inscription, mot de passe illisible, même message de connexion, 401 sans jeton, jeton expiré, jeton falsifié (3 façons), IDOR sur commande / profil / paiement, clé d'idempotence volée, route admin, livreur contre client, refus par défaut (inspection de toutes les routes), force brute et journaux, assignation de masse et valeurs, injection SQL (requêtes et lecture du code), jeton partenaire, écran d'autorisation. Les 11 tests du TP 1 tournent toujours, avec un jeton. Une seule commande : `npm test` (26 tests). `npm run test:sabotage` retire **26 protections** une par une sur une copie du projet : chaque fois, au moins un test passe au rouge.
- **Comptes et jetons des tests :** l'API démarre sur une base **en mémoire** remplie par le vrai seed, avec des **secrets générés à chaque lancement** (jamais écrits nulle part). Deux façons d'obtenir un jeton : `login()` (le vrai parcours, Argon2id compris) quand c'est ce qu'on teste, `tokenFor(id)` (signé avec la clé de test) sinon, pour aller vite et ne pas consommer la limite de débit. Les tests d'attaque fabriquent leurs jetons pirates avec `jose` (autre clé, `alg: none`, charge utile modifiée).
- **Ce qu'on a écarté, et pourquoi :** des tests qui ne regardent que le code HTTP (cas 9 du bloc 1 : un 403 avec la commande quand même créée serait vert) ; une base de test partagée avec le développement.

## Étape 12 (bonus) — L'écran d'autorisation

- **Ce qu'on a décidé :** le flux « authorization code » d'OAuth 2, réduit à l'essentiel (`src/oauth.ts`) :
  1. StatResto envoie le client sur `GET /v1/oauth/authorize?response_type=code&client_id=statresto&redirect_uri=…&scope=orders:read&state=…` ;
  2. page HTML « StatResto souhaite lire vos commandes » : le client se connecte **chez Miamzy** (StatResto ne voit jamais son mot de passe) et clique **Refuser** ou **Autoriser** ;
  3. Refuser → retour chez StatResto avec `error=access_denied`. Autoriser → un accord `grants` (ce client, `orders:read`) et un **code à usage unique** valable 60 s (seule son empreinte SHA-256 est en base) ;
  4. StatResto échange le code contre un jeton limité, avec **son secret** (`POST /v1/oauth/token`) ;
  5. le client voit ses accords (`GET /v1/me/grants`) et les révoque (`DELETE /v1/me/grants/{id}`) : le jeton est refusé dès la requête suivante.
- **Protections :** `redirect_uri` comparée **à l'identique** à celle enregistrée (sinon page d'erreur, jamais de redirection : pas de vol de code par redirection ouverte) ; `state` renvoyé tel quel (protection CSRF côté partenaire) ; page interdite en iframe (`frame-ancestors 'none'`, `X-Frame-Options: DENY`, contre le *clickjacking*) ; même limite d'échecs de connexion que `/auth/login` ; un code rejoué révoque l'accord (il a pu être volé) ; un compte livreur ou admin ne peut pas déléguer ses droits.
- **Ce qu'on a écarté, et pourquoi :** le flux implicite (jeton directement dans l'URL de retour : il finit dans l'historique du navigateur, déconseillé par OAuth 2.1) ; PKCE (indispensable pour une appli mobile ou une SPA sans secret ; StatResto est un serveur avec un secret, on l'ajoutera pour un client public) ; une vraie bibliothèque de serveur OAuth (trop lourde pour un seul partenaire).

## Bloc 2 — Les nouveaux cas d'erreur

| **N°** | **Situation** | **Code** | **Pourquoi** |
|---|---|---|---|
| 20 | Pas d'en-tête `Authorization` | 401 `unauthenticated` + `WWW-Authenticate: Bearer` | Il faut se connecter |
| 21 | Jeton falsifié, sans signature, d'une autre clé, mal formé | 401 `invalid-token` | On ne dit pas quelle vérification a échoué |
| 22 | Jeton expiré | 401 `token-expired` | L'appli sait qu'il faut se reconnecter |
| 23 | Accès partenaire révoqué ou expiré | 401 `token-revoked` | Demander un nouvel accès |
| 24 | Mauvais identifiants (compte existant ou non) | 401 `invalid-credentials` | Même message dans les deux cas |
| 25 | Rôle non autorisé sur la route | 403 `forbidden` | Connecté, mais pas le droit |
| 26 | Commande, profil, accord d'un autre | 404 `not-found` | Identique à « n'existe pas » : rien n'est révélé |
| 27 | 5 échecs de connexion sur un compte, ou 30 depuis une IP | 429 `too-many-login-attempts` + `Retry-After` | Même le bon mot de passe est refusé pendant le blocage |
| 28 | Adresse e-mail déjà utilisée à l'inscription | 409 `email-taken` | Conflit. Cela révèle qu'un compte existe : accepté pour l'ergonomie, l'inscription reste soumise à la limite de débit |
| 29 | Statut de commande inconnu | 422 `validation-error` | `errors` désigne `status` |
| 30 | Transition de statut impossible (`pending → delivered`) | 409 `invalid-transition` | Conflit avec l'état de la commande |
