#!/usr/bin/env bash
# Preuve de l'étape 7 : la même commande avec et sans code promo, et ce que voit une appli
# installée avant l'étape 7 (qui n'envoie jamais promoCode).
# Usage : API lancée (npm run dev), puis : bash scripts/preuve-etape7.sh [URL_API]
set -euo pipefail
API="${1:-http://localhost:3000/v1}"
CART='"userId":1,"items":[{"menuItemId":10,"quantity":2},{"menuItemId":11,"quantity":1}]'

post() {
  echo "\$ POST /restaurants/3/orders  $1"
  curl -s -i -X POST "$API/restaurants/3/orders" -H 'Content-Type: application/json' -d "$1" \
    | grep -i -E '^(HTTP|location)|^\{' | tr -d '\r'
  echo
}

echo "== 1. Même panier SANS code promo (exactement le corps d'une appli d'avant l'étape 7)"
post "{$CART}"

echo "== 2. Même panier AVEC le code BIENVENUE10 (-10 %)"
OUT=$(post "{$CART,\"promoCode\":\"BIENVENUE10\"}"); echo "$OUT"; echo
PROMO_ID=$(echo "$OUT" | grep '^{' | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).id))')

echo "== 3. Même panier avec « miam5 » (-5,00 €, la casse est ignorée)"
post "{$CART,\"promoCode\":\"miam5\"}"

echo "== 4. promoCode à null : comme sans code"
post "{$CART,\"promoCode\":null}"

echo "== 5. Code inconnu : 422, rien n'est créé"
post "{$CART,\"promoCode\":\"GRATUIT100\"}"

echo "== 6. Code expiré : 422"
post "{$CART,\"promoCode\":\"NOEL2025\"}"

echo "== 7. Code mal formé : 422"
post "{$CART,\"promoCode\":42}"

echo "== 8. Paiement de la commande $PROMO_ID (BIENVENUE10) : le montant débité est le total remisé, une seule fois"
curl -s -X POST "$API/orders/$PROMO_ID/payments" -H "Idempotency-Key: $(node -e 'console.log(crypto.randomUUID())')"
echo; echo

echo "== 9. Une ancienne commande (avant l'étape 7) : mêmes champs qu'avant, plus les 3 nouveaux"
curl -s "$API/orders/1"; echo
