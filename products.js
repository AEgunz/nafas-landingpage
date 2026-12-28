// Produits de la boutique. Chaque commande porte la marque de son produit au début de ses notes.
// Une commande sans marque (ancienne ou manuelle) est comptée avec les mugs, comme avant.
// kg = poids d'une pièce emballée ; fragile = option cochée par défaut chez Shiplayer.
const PRODUCTS = {
  mug: { tag: '[MUG_ORDER]', contents: 'Mug personnalisé', unit: { ar: 'كاس', en: 'mugs' }, kg: 0.5, fragile: true },
  key: { tag: '[KEY_ORDER]', contents: 'Porte-clés personnalisé', unit: { ar: 'بورت كلي', en: 'keychains' }, kg: 0.1, fragile: false }, // porte-clés vendu sans mug
  belt: { tag: '[BELT_ORDER]', contents: 'Ceinture chauffante et massage', unit: { ar: 'حزام', en: 'belts' }, kg: 0.5, fragile: false }
};

function productOf(order) {
  const notes = String((order && order.notes) || '');
  return ['belt', 'key'].find(p => notes.startsWith(PRODUCTS[p].tag)) || 'mug';
}

// Porte-clés vendus avec les mugs : 50 DH pièce ; dès 2 mugs + 2 porte-clés, 10 DH de moins sur chaque paire en plus. Mêmes prix dans mugs.html.
const KEYCHAIN_MAX = 10; // par modèle
const keychainTotal = (n, mugs) => n * 50 - Math.max(0, Math.min(n, mugs) - 1) * 10;
// Mugs : 85 DH le premier seul (frais « fragile » compris), 80 DH avec un porte-clés (pack à 130 DH), 150 DH les deux, 200 DH les trois, puis 65 DH chacun.
const mugsTotal = (n, keys) => n === 1 ? (keys ? 80 : 85) : n === 2 ? 150 : 200 + (n - 3) * 65;
// Sans mug : 80 DH le premier, 140 DH les deux, puis 50 DH chacun. Mêmes prix dans mugs.html et admin.html.
const keychainAlone = n => n === 1 ? 80 : 140 + (n - 2) * 50;
const KEYCHAINS = { heart: 'القلب', round: 'الدائري' };

// Prix affichés sur /hizam : 129 DH la pièce, 249 DH les deux
const BELT_PRICES = { 1: 129, 2: 249 };
// Offre de bienvenue : chaque visiteur a 3 jours à partir de sa première visite, puis la pièce passe à 149 DH pour lui.
const BELT_PRICES_AFTER = { 1: 149, 2: 249 };
const BELT_OFFER_MS = 3 * 24 * 60 * 60 * 1000;
const BELT_COOKIE = 'belt_first_visit';

// Lit la date de première visite dans le cookie. Sans cookie valide, c'est une première visite.
function beltOffer(req, now = Date.now()) {
  const found = String(req.headers.cookie || '').match(/(?:^|;\s*)belt_first_visit=(\d{13})(?:;|$)/);
  const known = Boolean(found) && Number(found[1]) <= now;
  const first = known ? Number(found[1]) : now;
  const msLeft = Math.max(0, first + BELT_OFFER_MS - now);
  return { known, first, msLeft, prices: msLeft > 0 ? BELT_PRICES : BELT_PRICES_AFTER };
}

module.exports = { PRODUCTS, productOf, beltOffer, BELT_COOKIE, BELT_PRICES_AFTER, KEYCHAINS, KEYCHAIN_MAX, keychainTotal, keychainAlone, mugsTotal };
