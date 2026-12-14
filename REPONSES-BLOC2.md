# Études de cas, bloc 2 — Groupe : Rosier Kirill

Les 8 règles du cours (« Les 8 règles d'une API sûre ») et la règle de base :

| # | Règle | Notion | Le refus typique |
|---|---|---|---|
| 1 | **Connecté ne veut pas dire autorisé.** On vérifie le propriétaire à chaque requête. | Contrôle d'accès par objet (BOLA / IDOR, OWASP API1) | 404 |
| 2 | **On ne laisse jamais essayer à l'infini.** On limite, on ajoute un second facteur, on surveille. | Authentification (OWASP API2) | 429 |
| 3 | **Un jeton se vérifie à chaque requête.** La clé qui signe ne quitte jamais le serveur. | JWT (RFC 7519, RFC 8725) | 401 |
| 4 | **On délègue un accès limité.** Jamais de mot de passe partagé, jamais de passe-partout. | OAuth 2, scopes | 403 |
| 5 | **Le front affiche. L'API décide.** Une route sans règle est fermée. | Autorisation par fonction (BFLA, OWASP API5) | 403 |
| 6 | **Le formulaire aide. L'API vérifie.** Les champs autorisés, et les valeurs autorisées. | Validation côté serveur (OWASP API3, mass assignment) | 422 |
| 7 | **Une donnée reste une donnée. Jamais du code.** Requêtes préparées, toujours. | Injection | — |
| 8 | **Un secret dans le code n'est plus un secret.** Hors du code, hors de Git, hors du front. | Gestion des secrets (OWASP API8) | — |

Règle de base : **tout ce que le front cache, l'API doit le refuser.**

---

## Cas 1 — Le bulletin de Léa

- **Le problème :** la route vérifie que le jeton est valide (Léa est *connectée*), puis renvoie n'importe quel bulletin dont on donne l'id. Elle ne vérifie jamais que le bulletin 2088 *appartient* à celle qui le demande. C'est une IDOR (Insecure Direct Object Reference), première faille du classement OWASP API (BOLA).
- **Ce que l'attaquant peut faire, concrètement :** Léa remplace 2087 par 2088 dans l'URL et reçoit le bulletin d'un autre élève : notes, appréciations, absences, peut-être l'adresse des parents. Les id se suivent : une boucle `for id in 1..5000` avec son propre jeton récupère les bulletins de toute l'école. À 10 requêtes par seconde, 5 000 bulletins prennent **moins de 9 minutes** ; sans limite de débit, quelques secondes. N'importe quel élève connecté, pas besoin d'être un « hacker ».
- **La route vérifie :** que l'appelant a un jeton valide, et que le bulletin existe. **Elle ne vérifie pas :** que `bulletin.eleveId` est celui du jeton (ou que l'appelant est un parent de cet élève, un professeur de sa classe, l'administration).
- **La règle du cours :** **Règle 1 — Connecté ne veut pas dire autorisé.** On vérifie le propriétaire à chaque requête, et l'identité vient du jeton vérifié, jamais de l'URL. C'est l'incident 1 du cours (Hugo qui change 1042 en 1043 chez Tirelio).
- **Notre correction :**
  ```js
  app.get('/v1/bulletins/:id', verifierJeton, async (req, res) => {
    const bulletin = await db.bulletins.findOne({ id: req.params.id, eleveId: req.user.id }); // le filtre est DANS la requête
    if (!bulletin) return res.status(404).json({ title: 'Bulletin introuvable' });
    res.json(bulletin);
  });
  ```
  Mieux encore pour l'élève : une route `/v1/me/bulletins` sans id dans l'URL. Pour les profs et l'administration, une règle par rôle (la classe du prof, tout pour l'admin).
- **Quel code, et pourquoi :** **404**, la même réponse qu'un bulletin qui n'existe pas. Un 403 dirait « ce bulletin existe, mais il n'est pas à toi » : l'attaquant apprendrait quels id sont valides. Avec 404, il ne distingue pas « pas à moi » de « n'existe pas ». (403 se justifie quand l'existence de la ressource n'est pas un secret, par exemple une route admin connue de tous.)

## Cas 2 — Deux réponses, une nuit agitée

- **Ce qui s'est passé cette nuit :** une **attaque par force brute** sur la connexion : 40 000 essais depuis la même adresse en 3 h, soit environ 4 par seconde. Selon la forme : bourrage d'identifiants (*credential stuffing*, des couples e-mail / mot de passe volés ailleurs) ou essai de mots de passe courants (*password spraying*) sur une liste d'e-mails.
- **Le problème n° 1 :** aucune limite de tentatives. La route accepte un nombre illimité d'essais, à la vitesse de l'attaquant.
- **Le problème n° 2 (les messages) :** les deux réponses sont différentes : `401 « Mot de passe incorrect pour ce compte »` contre `404 « Aucun compte avec cet e-mail »`. Le code **et** le message disent si le compte existe : c'est une **énumération de comptes**.
- **Ce que l'attaquant apprend :** en envoyant n'importe quel mot de passe, il trie sa liste d'e-mails en « client de la boutique » / « pas client ». Il concentre ensuite ses 40 000 essais sur les seuls comptes réels, et peut envoyer à ces clients un hameçonnage crédible (« Votre commande Boutique… »). Savoir qu'une personne est cliente d'une boutique est déjà une fuite (une pharmacie, un site de rencontre…).
- **La règle du cours :** **Règle 2 — On ne laisse jamais essayer à l'infini.** On limite, on ajoute un second facteur, on surveille. Et un message de connexion ne dit pas ce qui est faux (« Identifiants incorrects » dans les deux cas).
- **Trois protections :**
  1. **Compteur d'échecs par compte** : 5 échecs en 15 min = compte bloqué 15 min, même avec le bon mot de passe (sinon l'attaquant sait qu'il a trouvé). Arrête l'attaque ciblée même répartie sur 1 000 adresses IP.
  2. **Limite par adresse IP** (comme la limite de débit du bloc 1, mais sur les échecs) : 30 échecs = IP bloquée. Arrête le *password spraying* sur des milliers de comptes.
  3. **Même réponse, même durée** que le compte existe ou non : même code 401, même message, et on calcule le hash même pour un e-mail inconnu (sinon la réponse rapide trahit le compte inexistant). En plus, les deux autres protections du cours : un **second facteur** (code d'une appli d'authentification : même avec le bon mot de passe, il manque quelque chose à l'attaquant) et la **surveillance** (journal des échecs, alerte quand ils s'enchaînent — 40 000 appels en une nuit auraient dû réveiller quelqu'un). Et des mots de passe hachés avec une fonction lente exprès (Argon2 ou bcrypt).
- **La réponse HTTP une fois protégée :**
  - mauvais identifiants, compte existant ou non :
    ```
    HTTP/1.1 401 Unauthorized
    Content-Type: application/problem+json
    { "type": "/errors/invalid-credentials", "title": "Identifiants incorrects", "status": 401,
      "detail": "E-mail ou mot de passe incorrect." }
    ```
  - après 5 échecs :
    ```
    HTTP/1.1 429 Too Many Requests
    Retry-After: 900
    { "type": "/errors/too-many-login-attempts", "status": 429,
      "detail": "Trop d'échecs de connexion. Réessayez dans 900 s, ou réinitialisez votre mot de passe." }
    ```

## Cas 3 — Qui es-tu ? Je te crois sur parole

- **Ce que fait la fonction :** elle coupe le jeton sur les points, prend la **2e partie** (la charge utile), la décode du base64 et lit `sub` et `role`. **Ce qu'elle ne fait pas :** vérifier la 3e partie, la **signature**. Elle ne vérifie ni l'algorithme, ni l'expiration (`exp`), ni l'émetteur. Elle *lit* le jeton, elle ne le *vérifie* pas. Le base64 n'est pas un chiffrement : tout le monde peut lire et réécrire cette partie.
- **Un membre devient coach, étape par étape :**
  1. il se connecte normalement et récupère son jeton (dans les outils du navigateur ou l'appli) ;
  2. il colle le jeton dans jwt.io (ou décode la 2e partie à la main) : `{ "sub": 318, "role": "membre" }` ;
  3. il remplace `"membre"` par `"coach"` (ou `"admin"`), réencode en base64url ;
  4. il remet le jeton modifié, avec l'ancienne signature (ou aucune), dans l'en-tête `Authorization` ;
  5. `utilisateurCourant()` renvoie `{ id: 318, role: "coach" }` : il voit les fiches des adhérents, modifie les plannings, etc. Il peut aussi changer `sub` pour devenir n'importe quel autre membre.
- **Ce qui manque dans le jeton :** une **date d'expiration** (`exp`) — et ils ne sont « jamais renouvelés ». Un jeton volé (téléphone perdu, journal de serveur, Wi-Fi public, extension de navigateur) donne l'accès **pour toujours**, et on ne peut pas le couper sans changer la clé pour tout le monde.
- **La règle du cours :** **Règle 3 — Un jeton se vérifie à chaque requête.** La clé qui signe ne quitte jamais le serveur. `decode` lit, `verify` vérifie.
- **Ce que doit faire la fonction, dans l'ordre :**
  1. l'en-tête existe et a la forme `Bearer <jeton>`, sinon 401 ;
  2. **vérifier la signature** avec la clé secrète du serveur, en imposant l'algorithme attendu (`algorithms: ['HS256']`) : un jeton `alg: none` ou signé avec une autre clé est rejeté ;
  3. vérifier `exp` (expiré = 401), et `iss` / `aud` (jeton bien émis par nous, pour nous) ;
  4. alors seulement, lire `sub` et `role` ; pour une action sensible, relire le rôle en base (il a pu changer).
  ```js
  const { payload } = await jwtVerify(token, cle, { algorithms: ['HS256'], issuer: 'salle-api', audience: 'salle' });
  ```
  Avec des jetons courts (15 min) et un jeton de renouvellement révocable côté serveur.

## Cas 4 — Le partenaire nutrition

- **À combien d'adhérents NutriApp a accès :** **12 000** — la clé d'API ouvre `/members/{id}/health-data` pour n'importe quel id, il suffit de les faire défiler (88, 89…). **À combien elle devrait avoir accès :** les **300** adhérents qui utilisent NutriApp, et qui ont accepté de partager leurs données avec elle.
- **Qui a donné son accord :** personne. La salle a décidé seule de transmettre à un tiers des **données de santé** (poids, rythme cardiaque, blessures) de 12 000 personnes. Au regard du RGPD, c'est grave : les données de santé sont des **données sensibles (article 9)**, interdites de traitement sauf exception, ici le **consentement explicite** de chaque personne. 11 700 personnes n'utilisent même pas NutriApp. Il faut aussi un contrat de sous-traitance, le principe de **minimisation** (pas les blessures si l'appli n'en a pas besoin), et une analyse d'impact. Sanction possible de la CNIL jusqu'à 4 % du chiffre d'affaires.
- **NutriApp est piratée, la clé fuit :** il faut **révoquer la clé immédiatement** (en émettre une nouvelle pour NutriApp), regarder les journaux pour savoir ce qui a été lu avec, **notifier la CNIL sous 72 h** et **informer les personnes** concernées (données de santé = risque élevé). Conséquence : comme il n'y a qu'**une** clé pour tous, la couper coupe le service pour les 300 utilisateurs légitimes, qui ne peuvent plus synchroniser jusqu'à la nouvelle clé. Et l'attaquant a pu lire les 12 000 dossiers, pas seulement 300.
- **La règle du cours :** **Règle 4 — On délègue un accès limité.** Jamais de mot de passe partagé, jamais de passe-partout : un jeton limité à qui, à quoi, pour combien de temps, accordé par l'utilisateur lui-même (OAuth 2).
- **Le fonctionnement qu'il aurait fallu (OAuth 2, « authorization code ») :**
  1. Dans NutriApp, l'adhérent clique « Connecter ma salle de sport » ;
  2. NutriApp l'envoie sur une page **de la salle** : « NutriApp souhaite lire votre poids et votre rythme cardiaque. Refuser / Autoriser » ; il se connecte **chez la salle** (NutriApp ne voit jamais son mot de passe) ;
  3. il clique Autoriser : la salle renvoie le navigateur vers NutriApp avec un **code à usage unique** ;
  4. NutriApp échange ce code (avec son propre secret) contre un **jeton limité** : *à qui* (cet adhérent seulement), *à quoi* (lecture du poids et du rythme cardiaque, pas des blessures), *pour combien de temps* (1 h, renouvelable) ;
  5. l'adhérent voit dans son espace « Applications connectées » et peut **retirer l'accès** à tout moment ; une fuite chez NutriApp se règle en révoquant ses jetons, sans toucher aux autres partenaires.

## Cas 5 — Le bouton invisible

- **Un vendeur peut-il obtenir l'export :** **oui**. La route n'exige qu'un jeton valide, n'importe lequel. **Comment il trouve l'adresse :** le code du front est téléchargé par **tous** les utilisateurs : il ouvre les outils de développement (onglet Sources ou Réseau), cherche `export` dans le JavaScript, et trouve `/v1/admin/export-clients`. Ou il devine (le préfixe `/admin/` est classique), ou il passe `isAdmin` à `true` dans la console React. Puis : `curl -H "Authorization: Bearer <son jeton>" /v1/admin/export-clients` → toute la base clients (noms, e-mails, téléphones, adresses, historique d'achat). Il la revend, ou part chez un concurrent avec.
- **Où est la règle aujourd'hui :** dans le **front**, qui n'est qu'un affichage, contrôlé par l'utilisateur. **Où elle devrait être :** dans l'**API**, sur la route elle-même, avant toute lecture en base. Cacher un bouton est de l'ergonomie, pas de la sécurité.
- **La différence avec le cas 1 :** les deux sont des problèmes d'autorisation, mais pas au même niveau.
  - Cas 1 : contrôle **au niveau de l'objet** (BOLA) — la fonction « voir un bulletin » est permise à l'élève, mais pas *ce* bulletin-là.
  - Cas 5 : contrôle **au niveau de la fonction** (BFLA, OWASP API5) — la fonction « exporter les clients » elle-même est interdite à ce rôle, quel que soit l'objet.
- **La règle du cours :** **Règle 5 — Le front affiche. L'API décide.** Une route sans règle est fermée.
- **Notre correction :**
  ```js
  const exiger = (...roles) => (req, res, next) =>
    roles.includes(req.user.role) ? next()
      : res.status(403).json({ title: 'Action interdite', detail: 'Réservé aux administrateurs.' });

  app.get('/v1/admin/export-clients', verifierJeton, exiger('admin'), async (req, res) => {
    res.json(await db.clients.findAll());
  });
  ```
  Et surtout, pour la route qu'on oubliera demain : tout le routeur `/v1/admin` monté derrière `exiger('admin')`, et un test qui échoue si une route n'a pas de règle (refus par défaut). Idéalement, un export de toute la base est aussi journalisé, et pagine ou s'envoie par e-mail à l'admin.
- **La réponse HTTP reçue par le vendeur :**
  ```
  HTTP/1.1 403 Forbidden
  { "type": "/errors/forbidden", "title": "Action interdite", "status": 403, "detail": "Réservé aux administrateurs." }
  ```
  403 et pas 404 : la route est connue (elle est dans le front), il n'y a rien à cacher ; 403 dit clairement « connecté, mais pas le droit ». Sans jeton : 401.

## Cas 6 — Le tarif qui n'existe pas

- **Les trois anomalies de la requête :**
  1. `"tarif": "agent"` — une valeur qui **n'existe pas** dans la liste (plein, jeune, senior) ; un tarif « agent » (réservé au personnel de la SNCF ?) obtenu sans justificatif ;
  2. `"prix": 0` — le **prix est envoyé par le client**, et la route l'enregistre tel quel : billet gratuit ;
  3. `"valide": true` — un champ **interne** (billet validé / payé / composté) que le client ne devrait jamais pouvoir fixer.
  `...req.body` recopie **tout** le corps en base : c'est l'assignation de masse (*mass assignment*). Demain, `"userId"`, `"classe": "1"` ou `"rembourse": true` passeraient aussi.
- **Pourquoi la liste déroulante n'a rien empêché :** elle n'existe que dans le navigateur. N'importe qui envoie la requête HTTP directement (curl, Postman, la console, un proxy comme Burp) avec le corps qu'il veut. La validation côté client sert le confort de l'utilisateur honnête ; la validation côté serveur sert la sécurité.
- **Quels champs le client a le droit d'envoyer :** `trajet` (un id qui doit exister) et `tarif` (une valeur de la liste). **Calculés par le serveur :** `prix` (à partir du trajet et du tarif), `valide` (après paiement), `userId` (depuis le jeton), la date d'émission, le numéro de billet.
- **La règle du cours :** **Règle 6 — Le formulaire aide. L'API vérifie.** Les champs autorisés, et les valeurs autorisées : deux listes blanches côté serveur.
- **Notre correction :**
  ```js
  const TARIFS = { plein: 1, jeune: 0.7, senior: 0.6 };      // la liste des valeurs, côté serveur

  app.post('/v1/billets', verifierJeton, async (req, res) => {
    const { trajet, tarif } = req.body;                         // la liste des champs : le reste est ignoré
    if (!Object.hasOwn(TARIFS, tarif)) {
      return res.status(422).json({ title: 'Données invalides',
        errors: [{ field: 'tarif', message: 'Valeurs permises : plein, jeune, senior.' }] });
    }
    const t = await db.trajets.findById(trajet);
    if (!t) return res.status(422).json({ errors: [{ field: 'trajet', message: 'Trajet inconnu.' }] });

    const billet = await db.billets.insert({
      trajetId: t.id, tarif, userId: req.user.id,
      prixCents: Math.round(t.prixPleinCents * TARIFS[tarif]),  // calculé ici
      valide: false,                                            // fixé ici, passe à true au paiement
    });
    res.status(201).json(billet);
  });
  ```
  Un tarif « jeune » ou « senior » demande en plus un justificatif vérifié (carte, date de naissance du compte).
- **La réponse HTTP pour un tarif inconnu :** `422 Unprocessable Content` (le JSON est bien formé, mais la valeur ne respecte pas le contrat), avec le champ fautif et les valeurs permises.

## Cas 7 — La recherche

- **La requête SQL envoyée quand `q` vaut `harry` :**
  ```sql
  SELECT * FROM livres WHERE titre LIKE '%harry%'
  ```
- **Quand `q` vaut `%' OR '1'='1` :**
  ```sql
  SELECT * FROM livres WHERE titre LIKE '%%' OR '1'='1%'
  ```
  La quote de l'attaquant ferme la chaîne : `'1'='1%'` est faux, mais `titre LIKE '%%'` est vrai pour tout titre non nul. La base renvoie **toute la table** `livres`. C'est une **injection SQL** : le texte tapé est devenu du code.
- **La table `adherents` est-elle en danger :** **oui**. Même base, même connexion : l'attaquant peut lire n'importe quelle table avec un `UNION` :
  ```
  q = %' UNION SELECT id, nom, email, mot_de_passe, NULL FROM adherents --
  ```
  Les adhérents (noms, e-mails, hashs des mots de passe) s'affichent comme des « livres » dans les résultats. Selon les droits du compte de base : modifier ou supprimer des tables (`; DROP TABLE adherents --` si les requêtes multiples sont permises), lire des fichiers du serveur. Et la route est **publique** : pas besoin de compte. Le nombre de colonnes se devine en quelques essais (`ORDER BY 5`).
- **La règle du cours :** **Règle 7 — Une donnée reste une donnée. Jamais du code.** Requêtes préparées, toujours : la structure d'un côté, les valeurs de l'autre.
- **Notre correction :**
  ```js
  app.get('/v1/livres', async (req, res) => {
    const q = String(req.query.q ?? '').slice(0, 100);
    const motif = '%' + q.replace(/[\\%_]/g, c => '\\' + c) + '%';   // % et _ tapés = texte, pas jokers
    res.json(await db.query(
      "SELECT id, titre, auteur FROM livres WHERE titre LIKE ? ESCAPE '\\' LIMIT 50", [motif]));
  });
  ```
  Le `?` envoie la valeur à part : la base ne la lit jamais comme du SQL. En plus : colonnes nommées (pas `SELECT *`), `LIMIT`, un compte de base en lecture seule pour cette route.
- **Avec un ORM, protégée d'office ?** **Non, pas d'office.** Les méthodes normales (`findMany({ where: { titre: { contains: q } } })`) paramètrent pour nous. Mais tous les ORM ont une porte vers le SQL brut (`$queryRawUnsafe`, `sequelize.query`, `knex.raw`, `whereRaw`) : si on y concatène `req.query.q`, l'injection revient à l'identique. Un ORM peut aussi être détourné autrement (un `orderBy` ou un nom de colonne venu du client). Il faut chercher le SQL brut dans tout le projet.

## Cas 8 — « C'est bon, je l'ai retirée »

- **La clé est-elle encore accessible :** **oui**. Git garde tout l'historique : `git show 7be0d13:config.js` (ce que montre l'énoncé) l'affiche, et n'importe qui peut cloner le dépôt public et lancer `git log -p`. Sur GitHub, le commit est consultable dans l'interface, et il a pu être cloné, forké, mis en cache. Des robots parcourent GitHub en continu à la recherche de clés (le préfixe `SG.` est celui de SendGrid) : une clé poussée publiquement est souvent exploitée **en quelques minutes**, pour envoyer du spam ou du hameçonnage au nom de la startup.
- **Le second problème, indépendant de Git :** `DB_PASSWORD: "admin123"` est un **mot de passe faible**, dans le top des listes de mots de passe courants : trouvable par force brute en quelques secondes, même sans fuite. Et les secrets sont **écrits dans le code** (un fichier `config.js` versionné) au lieu de vivre dans l'environnement.
- **La première chose à faire, avant de toucher au dépôt :** **révoquer la clé** chez SendGrid et en générer une nouvelle (et changer le mot de passe de la base, pour un mot de passe long et aléatoire). Un secret qui a fuité ne se cache pas : il se **remplace**. Ensuite : vérifier dans les journaux de SendGrid et de la base ce qui a été fait avec. Réécrire l'historique (`git filter-repo`, BFG) n'est qu'un nettoyage après coup : les copies déjà faites gardent la clé. Enfin, **prévenir** l'équipe, et les personnes concernées si des données sont sorties (obligation du RGPD).
- **La règle du cours :** **Règle 8 — Un secret dans le code n'est plus un secret.** Hors du code, hors de Git, hors du front.
- **Comment l'équipe aurait dû ranger ces deux valeurs :** dans des **variables d'environnement**, chargées depuis un fichier `.env` **ignoré par Git** (`.gitignore`), avec un `.env.example` versionné qui liste les noms sans les valeurs. En production : le gestionnaire de secrets de l'hébergeur (variables du service, Vault, AWS Secrets Manager…). Le code ne contient que `process.env.MAIL_API_KEY`. Et un garde-fou automatique : un scanner de secrets en pré-commit et dans la CI (gitleaks, GitHub secret scanning).

## Cas 9 — Neuf lignes, combien de failles ?

```js
1 app.post('/api/updateUser', async (req, res) => {
2   const moi = jwt.decode(req.headers.authorization);
3   const champs = Object.entries(req.body.fields)
4     .map(([nom, valeur]) => nom + "='" + valeur + "'").join(', ');
5   await db.query("UPDATE users SET " + champs + " WHERE id=" + req.body.id);
6   console.log('update par', moi, 'cle =', process.env.JWT_SECRET);
7   res.json(await db.query("SELECT * FROM users WHERE id=" + req.body.id));
8 });
```

### Les failles de sécurité

| # | Ligne | Faille | La règle du cours | Ce qu'un attaquant peut faire |
|---|---|---|---|---|
| 1 | 2 | `jwt.decode` **lit** le jeton sans vérifier la signature (ni l'expiration) | Règle 3 — un jeton se vérifie à chaque requête (cas 3) | Fabriquer un jeton à la main, sans clé, au nom de n'importe qui. En plus, `moi` n'est **jamais utilisé** pour décider : il n'y a de toute façon aucune authentification réelle ; un appel sans jeton passe aussi |
| 2 | 5, 7 | L'utilisateur modifié est `req.body.id`, pas celui du jeton | Règle 1 — connecté ne veut pas dire autorisé (cas 1) | Envoyer `"id": 1` et modifier le compte de l'admin (son e-mail, puis « mot de passe oublié » = prise de contrôle). Ou `"id": "1 OR 1=1"` : modifier **tous** les comptes d'un coup |
| 3 | 3-4 | `fields` est recopié tel quel : **n'importe quelle colonne** est modifiable | Règle 6 — les champs autorisés, assignation de masse (cas 6) | `{"fields": {"role": "admin"}}` → devenir administrateur. Aussi `password_hash`, `email`, `credit`, `email_verified`… |
| 4 | 4-5 | **Injection SQL** dans les noms ET les valeurs de `fields`, et dans `id` | Règle 7 — une donnée reste une donnée (cas 7) | Valeur `x', role='admin` ; nom `role='admin' --` ; id `0 OR 1=1`. Avec la ligne 7 : `id = 0 UNION SELECT … FROM payments` pour lire n'importe quelle table |
| 5 | 6 | La **clé de signature JWT écrite dans les journaux** (et le jeton complet de l'appelant) | Règle 8 — un secret ne va ni dans le code ni dans les journaux (cas 8) | Quiconque lit les logs (prestataire, outil de log en SaaS, fuite d'un fichier, ancien employé) récupère la clé et **signe des jetons valides pour n'importe qui, avec n'importe quel rôle**. Il faut alors changer la clé, ce qui déconnecte tout le monde |
| 6 | 7 | `SELECT *` renvoie **toute la ligne** : hash du mot de passe, rôle, e-mail, téléphone… | Ne renvoyer que le nécessaire, DTO en liste blanche (bloc 1, cas 5) | Combinée à la faille 2 : lire le hash et les données de n'importe quel compte (`"id": 1`, `"fields": {}`), puis casser le hash hors ligne |
| 7 | 1 | Aucun contrôle de rôle ni limite de débit sur une route d'écriture | Règle 5 — une route sans règle est fermée ; règle 2 — limiter | Boucler sur tous les id pour modifier ou aspirer toute la table `users` |

### Les défauts vus au bloc 1

| # | Ligne | Défaut | Ce qu'il faudrait |
|---|---|---|---|
| A | 1 | `POST /api/updateUser` : un **verbe dans l'URL** et un POST pour une modification partielle ; pas de version | `PATCH /v1/me` (ou `PATCH /v1/users/{id}` pour l'admin) |
| B | 2-7 | **Aucune gestion d'erreur ni de validation** : `req.body.fields` absent → `Object.entries(undefined)` lève une exception → **500** (au lieu de 400/422) ; utilisateur inexistant → `200` avec un tableau vide au lieu de 404 | Valider la forme (422 avec le champ fautif), 404 si introuvable, format d'erreur unique (Problem Details) |
| C | 7 | Réponse **non contrôlée** : `db.query` renvoie un tableau de lignes brutes (noms de colonnes de la base, `snake_case`) | Un DTO stable, en liste blanche, qui ne dépend pas du schéma |

### La plus grave

**La faille 1 (ligne 2, `jwt.decode`)**, à égalité avec la 5. Parce qu'elle n'a besoin de rien : pas de compte, pas d'accès aux logs, pas de connaissance de SQL. Tout ce que la route croit savoir de l'appelant est faux, et toutes les autres protections qu'on ajouterait (« seulement son propre id », « seulement si role = admin ») reposeraient sur un jeton fabriqué. La faille 5 a le même effet (fabriquer des jetons valides) mais demande d'abord d'accéder aux journaux — et elle est encore pire en impact car elle compromet **toutes** les routes de l'API, pas seulement celle-ci. En pratique, ici, l'injection SQL (4) donne aussi la base entière en une requête : dans ces neuf lignes, chacune de ces trois failles suffit à tout perdre.

### La route réécrite

```js
const CHAMPS_MODIFIABLES = { firstName: 'first_name', lastName: 'last_name', phone: 'phone' }; // liste blanche

app.patch('/v1/me', verifierJeton, limiteDeDebit, async (req, res) => {
  // verifierJeton : jwtVerify(token, cle, { algorithms: ['HS256'] }) → req.user = { id, role }, sinon 401
  const body = req.body ?? {};
  const noms = Object.keys(CHAMPS_MODIFIABLES).filter((k) => body[k] !== undefined); // role, id, password… ignorés
  if (noms.length === 0) return erreur(res, 422, 'Aucun champ modifiable (firstName, lastName, phone).');
  for (const k of noms) {
    if (typeof body[k] !== 'string' || body[k].length > 50) return erreur(res, 422, `${k} invalide.`);
  }

  // Noms de colonnes tirés de NOTRE liste, valeurs en paramètres, id tiré du JETON
  const set = noms.map((k) => `${CHAMPS_MODIFIABLES[k]} = ?`).join(', ');
  await db.query(`UPDATE users SET ${set} WHERE id = ?`, [...noms.map((k) => body[k]), req.user.id]);

  console.info('profil modifié', { userId: req.user.id, champs: noms });  // qui, quoi : jamais de secret ni de valeur
  const u = await db.query('SELECT id, first_name, last_name, phone FROM users WHERE id = ?', [req.user.id]);
  res.json({ id: u.id, firstName: u.first_name, lastName: u.last_name, phone: u.phone }); // DTO
});
```

Changer l'e-mail ou le mot de passe passe par des routes dédiées (confirmation par e-mail, ancien mot de passe demandé). Changer un rôle : une route admin séparée, `PATCH /v1/admin/users/{id}/role`, réservée au rôle admin.

### Les consignes à donner à une IA pour qu'elle ne produise pas ce code

> - Vérifie les jetons avec `jwt.verify` (algorithme imposé, expiration vérifiée), jamais `jwt.decode`. Refuse avec 401 tout jeton invalide.
> - L'identité de l'utilisateur vient **uniquement** du jeton vérifié. N'utilise jamais un id venu du corps, de l'URL ou de la query pour dire « qui je suis ». Un utilisateur ne modifie que ses propres données ; l'admin passe par des routes séparées protégées par rôle.
> - Toutes les requêtes SQL sont **paramétrées** (`?`). Ne concatène jamais une donnée reçue dans du SQL, ni comme valeur, ni comme nom de colonne.
> - Liste blanche explicite des champs modifiables (`firstName`, `lastName`, `phone`) ; tout autre champ est ignoré. Le rôle, l'e-mail, le mot de passe et l'id ne sont jamais modifiables par cette route.
> - N'écris jamais de secret (clé, mot de passe, jeton) dans les journaux. Journalise l'id de l'utilisateur et les noms des champs modifiés, pas les valeurs.
> - Pas de `SELECT *` : renvoie un DTO en liste blanche, sans hash ni donnée interne.
> - Respecte le contrat : `PATCH /v1/me`, 422 avec le champ fautif, erreurs au format Problem Details, jamais de 500 pour une erreur du client.
> - Écris les tests qui prouvent les refus : jeton falsifié → 401, `role: admin` ignoré, id d'un autre ignoré, injection → aucune modification.
