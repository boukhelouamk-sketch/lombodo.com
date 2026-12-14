/* Lombodo EUROPE — shared cart (localStorage).
   Used by eu.html (product page), eu-boutique.html (catalogue) and
   eu-panier.html (cart page). Plain script, no modules.
   Cart lines: [{ color, size, qty }] — one product for now
   (the ensemble, 49,99 €); the price constant lives here so every
   page computes the same subtotal. */
var EU_CART_KEY = 'lombodo_eu_cart';
var EU_PRICE_EUR = 49.99;
var EU_SIZES = ['S', 'M', 'L'];
/* Same colour data as the COLORS array in eu.html (id → French name). */
var EU_COLORS = [
  { id: 'negro',       fr: 'Noir' },
  { id: 'gris-fonce',  fr: 'Gris foncé' },
  { id: 'azul-gris',   fr: 'Gris bleuté' },
  { id: 'marron',      fr: 'Brun camel' },
  { id: 'taupe',       fr: 'Beige foncé' },
  { id: 'gris-verde',  fr: 'Taupe gris' },
  { id: 'beige-claro', fr: 'Beige clair' },
  { id: 'crema',       fr: 'Crème' },
  { id: 'blanco',      fr: 'Blanc' }
];

function euColorName(id) {
  var c = EU_COLORS.filter(function (x) { return x.id === id; })[0];
  return c ? c.fr : id;
}

function getCart() {
  try {
    var raw = localStorage.getItem(EU_CART_KEY);
    var cart = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(cart)) return [];
    return cart
      .filter(function (l) {
        return l && typeof l.color === 'string' && l.color &&
          EU_SIZES.indexOf(l.size) >= 0 && parseInt(l.qty, 10) > 0;
      })
      .map(function (l) {
        return { color: l.color, size: l.size, qty: Math.min(5, parseInt(l.qty, 10) || 1) };
      });
  } catch (e) { return []; }
}

function saveCart(cart) {
  try { localStorage.setItem(EU_CART_KEY, JSON.stringify(cart)); } catch (e) {}
  updateCartBadges();
}

/* Adds qty units of color+size, merging with an existing line of the
   same colour and size (per-line cap: 5, like the product page). */
function addToCart(color, size, qty) {
  qty = Math.min(5, Math.max(1, parseInt(qty, 10) || 1));
  var cart = getCart();
  for (var i = 0; i < cart.length; i++) {
    if (cart[i].color === color && cart[i].size === size) {
      cart[i].qty = Math.min(5, cart[i].qty + qty);
      saveCart(cart);
      return cart;
    }
  }
  cart.push({ color: color, size: size, qty: qty });
  saveCart(cart);
  return cart;
}

function removeFromCart(color, size) {
  var cart = getCart().filter(function (l) {
    return !(l.color === color && l.size === size);
  });
  saveCart(cart);
  return cart;
}

function clearCart() { saveCart([]); }

function cartCount() {
  return getCart().reduce(function (n, l) { return n + l.qty; }, 0);
}

function cartSubtotal() {
  return cartCount() * EU_PRICE_EUR;
}

/* Every page shows the cart link as « Panier <span id="cart-count">(n)</span> »;
   refresh all such badges (id or class) with the live count. */
function updateCartBadges() {
  var txt = '(' + cartCount() + ')';
  document.querySelectorAll('#cart-count, .cart-count').forEach(function (el) {
    el.textContent = txt;
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', updateCartBadges);
} else {
  updateCartBadges();
}
