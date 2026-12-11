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
