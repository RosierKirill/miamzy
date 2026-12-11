# Études de cas — Groupe : Rosier Kirill

Principes du cours utilisés :
- ressources et verbes HTTP ;
- codes de statut et format d'erreur unique ;
- pagination ;
- idempotence ;
- ne renvoyer que le nécessaire (DTO en liste blanche) ;
- limite de débit ;
- versionnement et compatibilité ;
- contrat d'API écrit avant le code ;
- tests qui vérifient une valeur métier.

---

## Cas 1 — Les routes de l'intranet

| Où est le problème ? | Quel dégât ? (prix, sécurité, scalabilité) | Quel principe du cours ? |
|----------------------|---------------------------------------------|--------------------------|
| L'action est écrite dans l'URL (`getStudents`, `delete`, `update`) au lieu d'être portée par la méthode HTTP. Les noms changent de forme d'une route à l'autre (`/getStudents`, `/student`, `/Notes_list`). La dernière route **modifie** des données avec un `GET`. | **Sécurité** : un simple lien `GET /getStudentNotes?student=4&delete=true`, collé dans Teams ou Slack, est ouvert automatiquement par l'aperçu de lien : les notes de l'élève 4 sont supprimées sans que personne n'ait cliqué. **Prix** : chaque nouveau développeur doit lire la doc pour deviner 5 URL qui ne suivent aucune règle, et chaque route est une exception à maintenir. | Ressources et verbes HTTP : l'URL désigne une **ressource** (un nom au pluriel), la méthode dit l'**action**. `GET` est *sûr* (il ne modifie rien) et *idempotent*. |

**Ma correction :**

```
GET    /v1/students                  liste des élèves (paginée)
DELETE /v1/students/4                supprime l'élève 4
GET    /v1/grades                    liste des notes (paginée, filtrable : ?studentId=4)
PATCH  /v1/grades/{gradeId}          modifie une note (PUT pour remplacer la note entière)
GET    /v1/students/4/grades         notes de l'élève 4, en lecture seule
```

Mêmes conventions partout : noms au pluriel, en minuscules, identifiants dans le chemin, version en préfixe. Les URL se devinent sans documentation.

**Le danger particulier de la dernière ligne :** c'est un `GET` qui supprime. Or tout le web considère qu'un `GET` ne modifie rien, et peut donc l'appeler sans demander :
- les aperçus de liens (Slack, Teams, Outlook) ouvrent l'URL dès qu'elle est collée ;
- le navigateur précharge les liens et rejoue les `GET` avec le bouton Précédent ou l'historique ;
- les robots d'indexation et les antivirus de messagerie suivent les liens d'un e-mail ;
- une simple balise `<img src="https://intranet/getStudentNotes?student=4&delete=true">` dans une page déclenche la suppression avec la session de l'enseignant qui la consulte (CSRF) ;
- un proxy ou un CDN peut mettre la réponse en cache, et la supprimer « une seule fois » pour tout le monde.

Il suffit d'un lien partagé pour effacer des notes, sans clic et sans trace d'intention.

---

## Cas 2 — La place F7

| Où est le problème ? | Quel dégât ? (prix, sécurité, scalabilité) | Quel principe du cours ? |
|----------------------|---------------------------------------------|--------------------------|
| L'API répond `200 OK` alors que la réservation a **échoué**. L'erreur est cachée dans le corps, sous un code maison (`E42`) que l'appli ne comprend pas. L'appli se fie au 200 et affiche « Réservation confirmée ». | **Prix et image** : deux spectateurs se présentent pour la même place F7. Il faut rembourser l'un d'eux (environ 12 €), plus le temps du personnel, une mauvaise note sur l'App Store et un client perdu. Sur un samedi soir avec 3 % de conflits sur 2 000 réservations, cela fait 60 clients mécontents. **Scalabilité de l'équipe** : chaque client de l'API (appli iOS, Android, site, bornes) doit apprendre la liste des codes `E..`. | Codes de statut et format d'erreur unique : le **code HTTP** dit si ça a marché, et le corps suit **un seul format** standard (Problem Details, RFC 9457), avec un message qui dit quoi faire. |

**Ma correction :**

```http
HTTP/1.1 409 Conflict
Content-Type: application/problem+json

{
  "type": "https://api.cinema.fr/errors/seat-already-booked",
  "title": "Place déjà réservée",
  "status": 409,
  "detail": "La place F7 de la séance 12 vient d'être réservée par quelqu'un d'autre. Choisissez une autre place.",
  "instance": "/v1/screenings/12/bookings",
  "seat": "F7",
  "availableSeatsUrl": "/v1/screenings/12/seats?available=true"
}
```

- **409 Conflict** : la requête est correcte, mais elle entre en conflit avec l'état actuel de la ressource (la place est déjà prise). L'appli peut alors proposer d'autres places au lieu d'afficher « confirmée ».
- Côté serveur, il faut aussi un **verrou en base** : une contrainte `UNIQUE (screening_id, seat)` sur les réservations. Ainsi, deux requêtes simultanées ne peuvent pas réserver toutes les deux la place F7. La seconde reçoit le 409. Sans ce verrou, même avec un bon code HTTP, les deux réservations pourraient passer.
- La réservation porte sur une **séance** (`/screenings/12/bookings`), pas un film : le film 12 passe à plusieurs horaires.

**Que voulait dire E42 ? Qui est censé le savoir ?** Personne côté client. Seul le développeur back qui l'a inventé le sait, ou peut-être un tableau perdu dans un wiki. Le développeur de l'appli ne peut pas le deviner, le spectateur encore moins, et l'équipe support non plus. Un code d'erreur doit se comprendre seul : le statut HTTP pour la machine, `title` et `detail` pour l'humain, `type` pour la doc.

---

## Cas 3 — La page d'accueil met 9 secondes

| Où est le problème ? | Quel dégât ? (prix, sécurité, scalabilité) | Quel principe du cours ? |
|----------------------|---------------------------------------------|--------------------------|
| La route renvoie **toute la table** (`SELECT *` sans `LIMIT`) : 80 000 produits, avec toutes leurs colonnes, pour en afficher 12. Ça passait avec 40 produits, parce que la quantité de données grossit avec le catalogue, pas avec le besoin de l'écran. | **Scalabilité** : à environ 1 Ko par produit, chaque visite transfère environ 80 Mo de JSON. Pendant que la base lit 80 000 lignes, elle est occupée pour tous les autres visiteurs : 50 visiteurs en même temps suffisent à la saturer. **Prix** : 10 000 visites par jour, c'est 800 Go de bande passante par jour, une base surdimensionnée et des clients qui partent (au-delà de 3 s, plus de la moitié des visiteurs mobiles abandonnent). Sur mobile, cela vide le forfait de données du client. | Pagination : la base ne lit **que la page demandée**, avec une taille par défaut et un maximum imposé par le serveur. |

**Ma correction :**

Requête du front :

```http
GET /v1/products?limit=12
GET /v1/products?limit=12&cursor=eyJpZCI6MTJ9     ← page suivante
```

Réponse de l'API :

```http
HTTP/1.1 200 OK
Content-Type: application/json

{
  "data": [
    { "id": 1, "name": "Mug Miamzy", "priceCents": 1290, "imageUrl": "https://cdn…/1.jpg" },
    … 12 produits au total …
  ],
  "limit": 12,
  "nextCursor": "eyJpZCI6MTJ9"
}
```

Côté base, seule la page est lue, et seules les colonnes utiles à l'écran :

```sql
SELECT id, name, price_cents, image_url
FROM products
WHERE id > ?            -- curseur : dernier id de la page précédente
ORDER BY id
LIMIT 13;               -- 12 + 1 pour savoir s'il existe une page suivante
```

Le curseur passe par l'index de la clé primaire : la page 1 et la page 6 000 coûtent le même temps. Un `OFFSET 72000`, lui, lit puis jette 72 000 lignes.

**Le front demande 500 000 produits d'un coup :** l'API **plafonne** au maximum (par exemple 100) et l'indique dans la réponse (`"limit": 100`). Le client voit qu'il n'a pas reçu ce qu'il demandait, et la base n'est jamais exposée. Refuser avec un 400 serait aussi possible, mais plafonner rend service au client qui veut juste « le plus possible ». Ce qui compte : **ce n'est jamais le client qui fixe la quantité lue en base.**

---

## Cas 4 — Trois dons de 20 €

| Où est le problème ? | Quel dégât ? (prix, sécurité, scalabilité) | Quel principe du cours ? |
|----------------------|---------------------------------------------|--------------------------|
| La route n'est **pas idempotente**. L'appli renvoie la même demande après une coupure réseau, et le serveur ne peut pas savoir que c'est la même : chaque envoi insère un don et débite la carte. Deuxième problème : le don est enregistré **avant** le débit, donc un débit refusé laisse un don fantôme. | **Prix** : Léa est débitée de 60 € au lieu de 20 €. Il faut rembourser 40 €, payer les frais bancaires, et traiter une contestation de paiement (chargeback, environ 15 à 20 € de frais par litige) si elle passe par sa banque. Sur un réseau mobile, quelques % des paiements sont rejoués : sur 10 000 dons par mois, cela fait des centaines de doubles débits. **Confiance** : pour une cagnotte, un double débit, c'est la fin de l'appli. | Idempotence : une requête rejouée avec la **même clé** produit **un seul effet** et **la même réponse**. |

**Ma correction, étape par étape :**

1. **L'appli**, au moment où Léa valide (une seule fois par intention de don), génère une clé unique : `Idempotency-Key: 6f1c2b7e-…` (un UUID). Elle **garde la même clé** pour tous les réessais automatiques de ce don. Un nouveau don, ce sera une nouvelle clé.
2. **Le serveur, au premier envoi :**
   - il réserve la clé en base, de façon atomique : `INSERT INTO idempotency_keys (key, request_hash, state) VALUES (?, ?, 'processing')`, avec une contrainte d'unicité sur `key` ;
   - il enregistre le don au statut `pending` ;
   - il appelle la banque **en lui transmettant la même clé** : les prestataires de paiement (Stripe, Adyen…) savent eux aussi dédoublonner ;
   - il passe le don à `succeeded` (ou `failed`), puis enregistre la réponse (statut et corps) avec la clé ;
   - il répond `201 Created`.
3. **Le serveur, au deuxième envoi** (même clé) : la clé existe déjà. Il **ne refait rien** et renvoie **exactement la même réponse** `201`, avec le même don. L'appli affiche « Merci pour votre don » une seule fois. Si le premier envoi est encore en cours, il répond `409` (« en cours, réessayez »). Si la même clé arrive avec un autre montant, il répond `422` : c'est une erreur du client.
4. **Sans clé**, la requête est refusée avec un `400` qui explique quoi envoyer.
5. Les clés sont gardées 24 h : bien plus long que n'importe quel réessai automatique.

**L'ordre des deux opérations :** le don est inséré, **puis** la carte est débitée. Si le débit échoue (carte refusée, banque indisponible), `banque.debiter` lève une exception. Le don reste alors en base alors qu'aucun argent n'a été versé : la cagnotte affiche 20 € de trop, le collègue croit avoir reçu le don de Léa, et l'appli de Léa reçoit une erreur 500 et réessaie… ce qui insère un 2e don fantôme. Correction : le don est enregistré en `pending`, la carte est débitée, puis le don passe à `succeeded` ou `failed`. Seuls les dons `succeeded` comptent dans le total de la cagnotte.

Au passage, il faut aussi valider le montant (`montant` > 0, en centimes entiers) : le corps de la requête est actuellement accepté tel quel.

---

## Cas 5 — La fiche du conducteur

| Où est le problème ? | Quel dégât ? (prix, sécurité, scalabilité) | Quel principe du cours ? |
|----------------------|---------------------------------------------|--------------------------|
| Pour afficher un prénom et une note, l'API renvoie **toute la ligne** du conducteur : téléphone, adresse personnelle, IBAN, hash du mot de passe, numéro de permis. Tout passager peut les lire. | **Sécurité** : n'importe quel passager, et n'importe qui en appelant l'API avec `curl` sur `/v1/drivers/1`, `/2`, `/3`…, récupère l'adresse du domicile (harcèlement, cambriolage pendant le trajet), l'IBAN et le nom (fraude au prélèvement SEPA, usurpation), le permis (usurpation d'identité) et le hash du mot de passe (cassé hors ligne s'il est faible). **Prix** : c'est une violation de données personnelles au sens du RGPD : notification à la CNIL sous 72 h, et une amende pouvant atteindre 4 % du chiffre d'affaires mondial ou 20 M€. | Ne renvoyer que le nécessaire : un **DTO en liste blanche** décide champ par champ de ce qui sort, selon **qui** regarde. |

**Ma correction :**

| Visible par tous (passagers) | Réservé au conducteur lui-même | Ne sort jamais de l'API |
|---|---|---|
| `id`, `firstName`, `rating` | `phone`, `homeAddress`, `iban`, `licenseNumber` | `passwordHash` |

`GET /v1/drivers/12` renvoie seulement :

```json
{ "id": 12, "firstName": "Samir", "rating": 4.8 }
```

Le conducteur, une fois connecté, consulte ses propres données sur une autre route (`GET /v1/me`), qui ajoute la colonne du milieu. Côté code :
- la requête SQL ne lit que les colonnes utiles ;
- une fonction `toPublicDriver(row)` liste les 3 champs autorisés.

Une colonne ajoutée demain en base (par exemple `criminalRecordCheck`) ne sortira donc jamais par accident.

Le téléphone, s'il faut joindre le conducteur, passe par un numéro masqué ou une messagerie intégrée, jamais par le vrai numéro.

**« Ce n'est pas grave, le front ne les affiche pas. »** Ce n'est pas le front qui protège les données, c'est l'API. Tout ce qu'elle envoie est lisible dans l'onglet Réseau du navigateur, avec un proxy sur le téléphone, ou directement avec `curl`, sans passer par le front. Une donnée envoyée est une donnée publiée. Pour la même raison, il faut **lister ce qui est autorisé** au lieu de retirer ce qui est interdit : avec une liste noire, chaque nouvelle colonne sort par défaut.

---

## Cas 6 — La facture de mars

| Où est le problème ? | Quel dégât ? (prix, sécurité, scalabilité) | Quel principe du cours ? |
|----------------------|---------------------------------------------|--------------------------|
| L'API est ouverte à tous, **sans aucune limite**. Chaque appel déclenche un appel **payant** chez le fournisseur, même pour une donnée qui ne change pas d'une seconde à l'autre. Un seul partenaire qui boucle fait exploser la facture. | **Prix** : une page qui interroge l'API chaque seconde, ouverte par 500 visiteurs pendant 8 h, fait 500 × 28 800 = 14,4 millions d'appels par jour, soit 28 800 € **par jour** à 0,002 €. D'où la facture multipliée par 40. **Scalabilité** : le serveur de l'API et le fournisseur saturent, et les autres utilisateurs subissent des lenteurs ou des erreurs. | Limite de débit : chaque client est **compté**, et au-delà d'une limite il reçoit un **429** qui dit quand réessayer. S'y ajoute un second problème, hors des 9 règles : l'absence de **cache**. |

**Ma correction :**

- **Qui est compté :** chaque partenaire, avec une **clé d'API** (inscription gratuite, la clé est envoyée dans un en-tête `X-Api-Key`). Une limite par adresse IP, large, reste en garde-fou pour les appels sans clé.
- **Quelle limite**, à partir de l'usage normal : une page météo se rafraîchit au plus toutes les 10 minutes. Je fixe donc 60 requêtes par minute et 10 000 par jour par clé. Une offre payante permet d'aller au-delà.
- **Ce que répond l'API au-delà de la limite :**

```http
HTTP/1.1 429 Too Many Requests
Content-Type: application/problem+json
Retry-After: 30
RateLimit-Limit: 60
RateLimit-Remaining: 0

{ "type": "/errors/rate-limited", "title": "Trop de requêtes", "status": 429,
  "detail": "Votre clé a dépassé 60 requêtes par minute. Réessayez dans 30 s, ou passez à l'offre Pro." }
```

- Le contrôle se fait **avant** l'appel au fournisseur, sinon la requête refusée aurait déjà coûté de l'argent.

**Limite par IP et école de 800 étudiants :** les 800 étudiants sortent sur Internet avec **la même adresse**, donc ils partagent un seul compteur. Avec 60 requêtes par minute par IP, quelques étudiants épuisent la limite et les 795 autres reçoivent des 429 alors qu'ils n'ont rien fait. C'est le même problème avec les opérateurs mobiles, où des milliers d'abonnés partagent une IP. C'est pour cela que le comptage se fait **par clé d'API** (ou par utilisateur), et que la limite par IP n'est qu'un filet large.

**La météo de Lyon change-t-elle toutes les secondes ?** Non : les prévisions sont mises à jour toutes les heures environ. Il faut donc un **cache** côté serveur : la réponse du fournisseur est gardée **10 minutes par ville**. Avec 100 villes, cela fait au plus 100 × 6 × 24 = 14 400 appels payants par jour, soit **28,80 € par jour maximum**, quel que soit le nombre de visiteurs. J'ajoute aussi l'en-tête `Cache-Control: public, max-age=600`, pour que les navigateurs et un CDN servent eux-mêmes les répétitions, sans même arriver jusqu'à l'API. Le cache plafonne le coût, la limite de débit protège le service : il faut les deux.

---

## Cas 7 — La mise à jour du 3 mars

| Où est le problème ? | Quel dégât ? (prix, sécurité, scalabilité) | Quel principe du cours ? |
|----------------------|---------------------------------------------|--------------------------|
| Trois changements **cassants** (un champ renommé, un champ supprimé, un paramètre devenu obligatoire) ont été publiés **dans la v1 existante**. Or 200 000 applis installées, qui ne connaissent pas ces changements, l'utilisent encore. | **Prix** : 4 000 appels au support à environ 6 € l'appel, soit environ 24 000 € en une journée. S'y ajoutent les virements impossibles (des clients ne peuvent plus payer leur loyer), les notes d'une étoile sur les stores, les clients qui partent, et le risque d'un signalement au régulateur bancaire. L'appli corrigée met plusieurs jours à être validée par les stores, et une partie des utilisateurs ne mettra jamais à jour. | Versionnement et compatibilité : dans une version publiée, il est possible d'**ajouter**, mais pas de **retirer, renommer ou exiger**. Un changement cassant demande une nouvelle version, et l'ancienne reste servie pendant une période annoncée. |

**Les 5 lignes, pour une appli installée il y a six mois :**

| Changement | Cassant ? | Pourquoi |
|---|---|---|
| Ajout de `currency` | **Non** | L'ancienne appli ignore un champ qu'elle ne connaît pas. |
| `balance` devient `availableBalance` | **Oui** | L'appli lit `balance`, reçoit `undefined`, et affiche « NaN € », « 0 € » ou plante. Le client croit son compte vide. |
| Suppression de `iban` | **Oui** | L'écran « Mon RIB » est vide ou plante. « Peu utilisé » ne veut pas dire jamais utilisé : 2 % de 200 000, c'est 4 000 personnes. |
| `reason` obligatoire sur `POST /v1/transfers` | **Oui** | L'ancienne appli ne l'envoie pas, et chaque virement reçoit un 400 ou un 422 : **plus aucun virement possible** depuis l'appli. |
| Ajout de `GET /v1/accounts/{id}/cards` | **Non** | Une nouvelle route ne gêne personne. |

**Mon plan de mise à jour :**

- **Dans la v1, tout de suite :**
  - ajout de `currency` ;
  - ajout de la route `/cards` ;
  - ajout de `availableBalance` **à côté de** `balance`, qui est gardé avec la même valeur ;
  - `reason` **facultatif**, avec une valeur par défaut (« non précisé ») quand il manque.

  Rien ne casse, et la nouvelle appli peut déjà utiliser les nouveautés.
- **En v2 (`/v2/...`)** :
  - suppression de `balance` ;
  - suppression de `iban` de ce endpoint, s'il est vraiment déplacé ailleurs, par exemple `/v2/accounts/{id}/iban` ;
  - `reason` obligatoire.
- **La v1** reste servie et maintenue pendant au moins 6 à 12 mois. Elle est marquée dépréciée dans le contrat et dans les réponses (en-têtes `Deprecation` et `Sunset: <date>`). Les logs suivent le nombre d'appels v1 qui restent. Quand il devient faible, l'appli affiche « mise à jour obligatoire » avant l'arrêt de la v1.

**La ligne 2 sans rien casser :** j'**ajoute** `availableBalance` et je **garde** `balance`, qui renvoie la même valeur, marqué `deprecated: true` dans le contrat OpenAPI. Les nouvelles applis lisent `availableBalance`, les anciennes continuent de lire `balance`. `balance` n'est retiré qu'en v2.

---

## Cas 8 — La conversation

| Où est le problème ? | Quel dégât ? (prix, sécurité, scalabilité) | Quel principe du cours ? |
|----------------------|---------------------------------------------|--------------------------|
| Aucun **contrat** écrit : le format d'une commande a été décidé en une phrase (« {price, date} en gros »), puis changé sans prévenir la personne concernée. Personne n'a écrit de bug : chacun a codé ce qu'il croyait juste. | **Prix** : trois semaines de développement front faites sur un format faux, à reprendre sur **tous les écrans**. Pour deux développeurs, cela représente plusieurs milliers d'euros. Si ça part en production : des prix affichés 100 fois trop chers (« 2490 € » pour 24,90 €), des dates illisibles, des paniers abandonnés et des appels au support. | Contrat d'API **écrit avant le code** (OpenAPI), versionné dans Git, qui fixe pour chaque champ le **nom**, le **type**, l'**unité** et le **format**. |

**Ce qu'il aurait fallu produire le premier jour :** un fichier `openapi.yaml` dans le dépôt, relu et validé par Sarah et Tom avant toute ligne de code. Pour cette route :

```yaml
/v1/orders/{id}:
  get:
    summary: Consulter une commande
    responses:
      "200":
        content:
          application/json:
            schema:
              type: object
              required: [id, totalCents, currency, createdAt]
              properties:
                id:         { type: integer }
                totalCents: { type: integer, description: "Montant TTC en CENTIMES d'euro. 2490 = 24,90 €" }
                currency:   { type: string, example: EUR }
                createdAt:  { type: string, format: date-time, description: "ISO 8601 en UTC, ex. 2026-11-17T09:30:00Z" }
            example: { id: 42, totalCents: 2490, currency: EUR, createdAt: "2026-11-17T09:30:00Z" }
      "404": { description: Commande introuvable (format Problem Details) }
```

Avec ce contrat :
- Sarah développe tout de suite contre un **serveur factice** généré à partir du contrat (Prism par exemple), sans attendre Tom ;
- tout changement passe par une **modification du contrat**, relue par le front, et visible de toute l'équipe.

**Les malentendus de la conversation :**

1. **Le nom du champ** : Sarah attend `price`, Tom envoie `amount_cents`. « En gros » n'est pas une spécification.
2. **L'unité du prix** : Tom envoie des **centimes** (2490), Sarah affiche des **euros**, d'où « 2490 € » au lieu de 24,90 €.
3. **Le format de la date** : Tom envoie un **timestamp Unix en secondes** (`1795000000`), Sarah attend une date lisible. `new Date()` en JavaScript attend des millisecondes ou une chaîne ISO, d'où « Invalid Date », ou une date en janvier 1970 si le nombre est passé tel quel.
4. **Le nom de la date** : `date` annoncé, `created` livré (et ce n'est pas précisé : date de création, de livraison ou de paiement ?).
5. **Le changement silencieux** : le champ a été renommé « depuis lundi » et seul Karim a été prévenu, pas Sarah, qui consomme la route. Il n'y avait ni contrat, ni version, ni annonce.
6. **La convention de nommage** : `amount_cents` en snake_case, alors que le front attend du camelCase. Aucune convention n'a été fixée pour toute l'API.
7. **Aucune validation** : Sarah a répondu « ok je pars là-dessus » sur une description vague, sans exemple de réponse réelle ni format écrit.

---

## Cas 9 — Le test qui dit toujours oui

| Où est le problème ? | Quel dégât ? (prix, sécurité, scalabilité) | Quel principe du cours ? |
|----------------------|---------------------------------------------|--------------------------|
| Le test ne vérifie que le **code 200**, jamais le **montant**. La remise appliquée deux fois renvoie aussi un 200, donc le test est vert alors que le prix est faux. | **Prix** : 4,50 € perdus sur chaque panier de 50 € avec le code (40,50 € facturés au lieu de 45 €). Avec 100 commandes par jour pendant deux mois, cela fait environ 6 000 commandes, soit **environ 27 000 € perdus**, sans aucune alerte. Et une fausse confiance : l'équipe croit que la promo est testée. | Tests qui vérifient une **valeur métier**, et qu'il faut avoir déjà vus **échouer** (sabotage). |

**Ma correction :**

```js
test('BIENVENUE10 retire exactement 10 % du panier, une seule fois', async () => {
  // Panier connu : 2 articles à 25,00 € = 50,00 €
  const cart = await api.post('/v1/carts', { items: [{ productId: 3, quantity: 2 }] });
  expect(cart.body.totalCents).toBe(5000);

  const res = await api.post(`/v1/carts/${cart.body.id}/checkout`, { promoCode: 'BIENVENUE10' });

  expect(res.status).toBe(201);
  expect(res.body.subtotalCents).toBe(5000);
  expect(res.body.discountCents).toBe(500);   // 10 % de 50 €, pas 950
  expect(res.body.totalCents).toBe(4500);     // 45,00 €, pas 40,50 €

  // Et c'est bien 45,00 € qui est débité, pas seulement affiché
  const payment = await db.payments.findOne({ orderId: res.body.orderId });
  expect(payment.amountCents).toBe(4500);
});
```

Ce test aurait été rouge dès le premier jour du bug (`4050 ≠ 4500`). Pour m'assurer qu'il **peut** échouer, je l'ai fait passer au rouge en sabotant le calcul exprès.

**Deux autres cas à tester sur cette route :**
1. **Code invalide ou expiré** (`promoCode: 'NOEL2020'`) : la réponse est 422, le champ `promoCode` est désigné, et le total reste à 5000. Aucune commande n'est créée.
2. **Checkout envoyé deux fois** (double clic ou réessai réseau, avec la même clé d'idempotence) : une seule commande, un seul débit de 4500, et pas de seconde remise.

Autres cas utiles : panier vide (422), checkout sans code (total exactement 5000), code avec un montant minimum non atteint.

---

## Cas 10 — Sept lignes, combien de problèmes ?

**Les problèmes, et le principe concerné :**

| N° | Problème | Principe |
|---|---|---|
| 1 | **Tout l'objet `user` est renvoyé** : hash du mot de passe, e-mail, téléphone, adresse… | Ne renvoyer que le nécessaire (DTO en liste blanche) |
| 2 | **N'importe qui lit les commandes de n'importe qui** en changeant `?id=` : il n'y a aucun contrôle d'accès (IDOR), et les identifiants se suivent | Sécurité, et ne renvoyer que le nécessaire (contrôle d'accès traité au bloc 2) |
| 3 | **Identifiant inexistant → `user` vaut `null` → `user.id` plante** (voir plus bas) : pas de 404, une 500 ou un processus planté | Codes de statut et format d'erreur unique |
| 4 | **`req.query.id` n'est pas validé** : `?id=abc` donne une erreur interne. Avec Express, `?id[$ne]=0` est lu comme un **objet** `{ $ne: 0 }` : sur une base MongoDB, `findById` peut alors renvoyer le premier utilisateur venu (injection NoSQL) | Codes de statut (400 si mal formé), et validation des entrées |
| 5 | **Les commandes ne sont pas paginées** : un client fidèle a 3 000 commandes, toutes lues et renvoyées à chaque appel, avec tous leurs champs | Pagination |
| 6 | **Aucune limite de débit** : un script parcourt `id=1, 2, 3…` et aspire toute la base clients, ce qui, combiné aux problèmes 1 et 2, fait une fuite massive | Limite de débit |
| 7 | **Un verbe dans l'URL et pas de version** : `/getUserOrders?id=` au lieu de `GET /v1/users/{id}/orders` | Ressources et verbes HTTP, versionnement |
| 8 | **Aucune gestion d'erreur** : si la base est indisponible, l'exception remonte sans réponse propre | Codes de statut et format d'erreur unique |
| 9 | **Les commandes sont renvoyées brutes** : leurs champs internes (moyen de paiement, notes internes…) sortent aussi | Ne renvoyer que le nécessaire |

**Si l'identifiant demandé n'existe pas, ligne par ligne :**

1. `db.users.findById(req.query.id)` ne trouve rien et renvoie `null`. Il n'y a pas d'erreur à ce stade.
2. `db.orders.find({ userId: user.id })` : `user` vaut `null`, donc `user.id` lève `TypeError: Cannot read properties of null (reading 'id')`.
3. Le gestionnaire est `async` : l'exception devient une **promesse rejetée**. Avec Express 4, personne ne l'attrape :
   - aucune réponse n'est envoyée, et le client attend jusqu'à son délai d'expiration (30 à 120 s) ;
   - depuis Node 15, une promesse rejetée non gérée **arrête le processus** par défaut : **l'API tombe pour tout le monde**, à cause d'un seul identifiant inexistant.

   Avec Express 5, ou un gestionnaire d'erreurs, le client reçoit une 500, et peut-être la trace de la pile envoyée au client.
4. Dans tous les cas, le client ne reçoit jamais le **404** attendu : il ne peut pas distinguer « cet utilisateur n'existe pas » de « le serveur est en panne ».

**Du plus grave au moins grave :**

1. **La fuite de l'objet `user` (1), avec l'accès aux données des autres (2)** : chaque appel expose des données personnelles et un hash de mot de passe, pour **tous** les utilisateurs, à **n'importe qui**. C'est irréversible une fois sorti, et c'est une amende RGPD. Cela passe en premier parce que le dégât est déjà en cours, sans aucune action particulière de l'attaquant.
2. **Le plantage sur un identifiant inexistant (3)** : un seul `?id=999999` peut arrêter le serveur (Node ≥ 15), donc n'importe qui peut couper le service, sans compétence particulière.
3. **L'injection via `?id[$ne]=` (4)** : elle donne accès à un compte arbitraire. C'est grave, mais il faut connaître la technique.
4. **L'absence de limite de débit (6)** : elle transforme la fuite « une fiche à la fois » en aspiration de toute la base en quelques minutes.
5. **L'absence de pagination (5)** : réponses de plusieurs Mo pour les gros clients, base chargée, lenteurs pour tous. C'est un coût et un problème de scalabilité, pas une fuite.
6. **Les commandes brutes (9)** et **l'absence de gestion d'erreur (8)** : de la fuite secondaire et de la robustesse.
7. **Le verbe dans l'URL et l'absence de version (7)** : ça fonctionne, c'est de la dette : difficile à faire évoluer sans casser les clients, mais aucun dégât immédiat.

**La route réécrite :**

```ts
// GET /v1/users/{id}/orders?limit=20&cursor=…
router.get("/v1/users/:id/orders", rateLimit, async (req, res) => {
  const id = parseId(req.params.id);              // 400 Problem Details si ce n'est pas un entier positif
  // Bloc 2 : if (req.user.id !== id) throw forbidden();   ← uniquement SES commandes

  const user = await db.users.findById(id, { projection: { id: 1, firstName: 1 } }); // colonnes publiques seulement
  if (!user) throw notFound("L'utilisateur", id);  // 404 Problem Details, pas un plantage

  const limit = Math.min(parseLimit(req.query.limit, 20), 100);   // 20 par défaut, 100 maximum
  const before = parseCursor(req.query.cursor);                    // 400 si le curseur est falsifié
  const rows = await db.orders
    .find({ userId: id, ...(before && { id: { $lt: before } }) })
    .sort({ id: -1 })
    .limit(limit + 1)                                              // la base ne lit que la page
    .project({ id: 1, status: 1, totalCents: 1, createdAt: 1 });

  const page = rows.slice(0, limit);
  res.json({
    user: { id: user.id, firstName: user.firstName },             // DTO en liste blanche
    data: page.map((o) => ({ id: o.id, status: o.status, totalCents: o.totalCents, createdAt: o.createdAt })),
    limit,
    nextCursor: rows.length > limit ? encodeCursor(page.at(-1).id) : null,
  });
});
// Toutes les erreurs levées (400, 404, 429, base indisponible → 500 générique) passent par
// un gestionnaire unique qui répond en Problem Details, sans jamais divulguer de trace de pile.
```

Ce qu'apporte cette version :
- l'URL désigne une ressource, sous une version ;
- l'identifiant est validé, et un identifiant inexistant donne un 404 ;
- seuls les champs autorisés sortent ;
- les commandes sont paginées, et la base ne lit que la page ;
- le débit est limité ;
- les erreurs ont une seule forme ;
- la vérification « c'est bien mon compte » est prévue pour le bloc 2.
