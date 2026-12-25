// Produits de la boutique. Chaque commande porte la marque de son produit au début de ses notes.
// Une commande sans marque (ancienne ou manuelle) est comptée avec les mugs, comme avant.
// kg = poids d'une pièce emballée ; fragile = option cochée par défaut chez Shiplayer.
const PRODUCTS = {
  mug: { tag: '[MUG_ORDER]', contents: 'Mug personnalisé', unit: { ar: 'كاس', en: 'mugs' }, kg: 0.5, fragile: true },
  belt: { tag: '[BELT_ORDER]', contents: 'Ceinture chauffante et massage', unit: { ar: 'حزام', en: 'belts' }, kg: 0.5, fragile: false }
};

function productOf(order) {
  return String((order && order.notes) || '').startsWith(PRODUCTS.belt.tag) ? 'belt' : 'mug';
}

// Prix affichés sur /hizam : 129 DH la pièce, 249 DH les deux
const BELT_PRICES = { 1: 129, 2: 249 };

module.exports = { PRODUCTS, productOf, BELT_PRICES };
