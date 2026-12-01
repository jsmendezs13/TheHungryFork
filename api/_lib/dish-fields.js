// api/_lib/dish-fields.js
//
// The single list of what a restaurant may change about its own dish, and what
// it may not. manager-dish.js validates against this; manager.html draws a
// form from the matching labels. If the two ever drift, the server rejects the
// unknown field — the checkbox silently fails to save, which is the safe way
// round for a mistake like that to fail.

// ── The 30 allergen columns, exactly as they are named in the database ──────
//
// Ordered by how much harm getting one wrong does. The first nine are the
// major allergens recognised in the United States and account for the large
// majority of serious reactions; they are listed first so a busy manager sees
// them before anything else.
export const ALLERGENS = [
  // The major nine
  'allergen_milk_dairy', 'allergen_eggs', 'allergen_fish', 'allergen_crustaceans',
  'allergen_tree_nuts', 'allergen_peanuts', 'allergen_wheat', 'allergen_soy',
  'allergen_sesame',
  // Widely declared elsewhere, and common enough to matter
  'allergen_molluscs', 'allergen_gluten_cereals', 'allergen_celery',
  'allergen_mustard', 'allergen_sulphites', 'allergen_lupin',
  // The rest
  'allergen_coconut', 'allergen_corn_maize', 'allergen_other_seeds',
  'allergen_other_legumes', 'allergen_buckwheat', 'allergen_rice',
  'allergen_fruits', 'allergen_vegetables', 'allergen_garlic_onion',
  'allergen_spices_herbs', 'allergen_meat_alpha_gal', 'allergen_gelatin_collagen',
  'allergen_yeast', 'allergen_additives_preservatives', 'allergen_other',
];

// ── Free-text fields, with the longest they may be ─────────────────────────
export const TEXT_FIELDS = {
  name:          80,
  description:   600,
  about:         4000,
  ingredients:   1000,
  modifications: 1000,
  wine:          400,
  cocktail:      400,
  allergens_text: 1000,

  // How the dish is classified. Short labels, not essays.
  dish_type:      60,
  cuisine_origin: 60,
  main_ingredient: 60,
  protein_type:   60,
  cooking_method: 60,
  flavor_profile: 60,
  meal_moment:    60,
  temperature:    60,
  spice_level:    60,
  portion_format: 60,
};

// ── Never editable from a browser, and why ─────────────────────────────────
//
//   image, image_open  photography is work Sebastian is paid for
//   slug               it is in URLs and in the category routing
//   restaurant_id      nobody moves a dish to another restaurant
//   id                 obviously
//
// The dish NAME is editable. An earlier version of this file locked it on the
// grounds that reviews were attached to it — that was simply wrong. Reviews
// point at dish_id. A restaurant renaming its own dish breaks nothing.
export const LOCKED = ['id', 'slug', 'restaurant_id', 'image', 'image_open'];

// ── Drinks (r39, migration 26) ─────────────────────────────────────────────
// The kind of a drink. The menu shows the drinks in their own carousel:
// Bartender's Pick, Wines, Cocktails, Beers, Spirits (gin, whiskey, tequila,
// vodka, rum, or another spirit) and Top Rated Drinks.
export const DRINK_KINDS = ['wine', 'cocktail', 'classic', 'frozen', 'beer', 'draft', 'shot', 'party', 'gin', 'whiskey', 'tequila', 'vodka', 'rum', 'spirit'];   // r78: draft (migration 53)   // r40: shot; r61: frozen, party (migration 44); r72: classic (Los Clásicos, migration 49)
// A dish's pairings are chosen from the restaurant's drinks: the Sommelier's
// Recommendation from its wines, the Suggested Cocktail from its cocktails.
export const PAIRINGS = { pair_wine_id: 'wine', pair_cocktail_id: 'cocktail' };

// ── Drink prices (r40, migration 27) ───────────────────────────────────────
// A wine by the Glass and by the Bottle; a spirit as a Shot, as a Mixed drink
// (rum and Coke, gin and tonic…) and by the Bottle. Empty = not sold that way.
export const DRINK_PRICES = ['price_glass', 'price_bottle', 'price_shot', 'price_mixed'];

export function isAllergen(field) {
  return ALLERGENS.includes(field);
}

// ── The Happy Hour (r58, migration 42) ─────────────────────────────────────
// A drink's Happy Hour price. The drinks that have one are the Happy Hour part
// of the drinks' menu, at that price. Empty = not in Happy Hour.
export const HAPPY_HOUR_PRICE = 'happy_hour_price';
// r78 (30 Nov 2026, migration 53): a drink of the Menu in the Bottomless too (Havana's "90 min Bottomless"), at this price.
// Empty = not in it. Like the Happy Hour price.
export const BOTTOMLESS_PRICE = 'bottomless_price';
// r72 (migration 49): which menu a dish is on. 'main' = the menu (and the Happy Hour too, at its Happy Hour price, when
// it has one); 'brunch' = only on the Brunch; 'happy-hour' = only in the Happy Hour (at its price).
export const MENUS = ['main', 'brunch', 'happy-hour'];

// ── Fork's Rating: the kinds of dishes for the dish search (29 Nov 2026, migration 51) ───────────────────
// The same keys as the table fr_categories. Seb's Analytics chooses a dish's kind by hand in Manager (only the platform
// admin); otherwise the database picks it from the dish's name (fr_guess_category). Restaurants never have to.
export const FR_CATEGORIES = [
  ['steak', 'Steak'], ['tacos', 'Tacos'], ['burgers', 'Burgers'], ['seafood', 'Fish & Seafood'], ['chicken', 'Chicken'], ['pork', 'Pork'],
  ['beef', 'Beef'], ['wings', 'Wings'], ['burritos', 'Burritos'], ['enchiladas', 'Enchiladas'], ['quesadillas', 'Quesadillas'], ['fajitas', 'Fajitas'],
  ['nachos', 'Nachos'], ['empanadas', 'Empanadas'], ['sandwiches', 'Sandwiches'], ['pasta', 'Pasta'], ['pizza', 'Pizza'], ['salads', 'Salads'],
  ['soups', 'Soups'], ['brunch', 'Brunch & Eggs'], ['small-plates', 'Small Plates'], ['sides', 'Sides'], ['desserts', 'Desserts'], ['more-food', 'More Dishes'],
  // migration 54 (30 Nov): the drinks, in Sebastian's order
  ['cocktails', 'Cocktails'], ['frozen', 'Frozen'], ['hot-cocktails', 'Hot Cocktails'], ['draft', 'Draft'], ['beer', 'Bottles & Cans'], ['wine', 'Wine'],
  ['sparkling', 'Sparkling Wine'], ['party', 'Party Drinks'], ['shots', 'Shots'], ['spirits', 'Spirits'], ['mocktails', 'Mocktails'], ['no-alcohol', 'Non-alcoholic'],
];
export const FR_CATEGORY_KEYS = FR_CATEGORIES.map(([k]) => k);
// Fork's Rating's "Made with" (30 Nov 2026, migration 54), in Sebastian's order: what a drink is made with. Seb's Analytics
// chooses it by hand in Manager; otherwise the database finds it in the drink's words (fr_guess_made_with).
export const FR_MADE_WITH = ['vodka', 'tequila', 'mezcal', 'rum', 'gin', 'whiskey', 'bourbon', 'scotch', 'rye', 'sake', 'brandy'];
// What opens under a kind of drink, or under a spirit (the third level of Spirits) on Fork's Rating (30 Nov 2026,
// migration 54): the same lists as the table fr_types. Seb's Analytics chooses a drink's by hand in Manager ('none' =
// none); otherwise the database finds it in the drink's words (fr_guess_type).
export const FR_TYPES = {
  draft: [['lager', 'Lager'], ['pilsner', 'Pilsner'], ['ipa', 'IPA'], ['pale-ale', 'Pale Ale'], ['amber', 'Amber & Red'], ['wheat', 'Wheat'], ['stout', 'Stout & Porter'], ['sour', 'Sour'], ['cider', 'Cider']],
  beer: [['lager', 'Lager'], ['pilsner', 'Pilsner'], ['ipa', 'IPA'], ['pale-ale', 'Pale Ale'], ['amber', 'Amber & Red'], ['wheat', 'Wheat'], ['stout', 'Stout & Porter'], ['sour', 'Sour'], ['cider', 'Cider'], ['seltzer', 'Hard Seltzer']],
  wine: [['red', 'Red'], ['white', 'White'], ['rose', 'Rosé'], ['orange', 'Orange']],
  sparkling: [['champagne', 'Champagne'], ['prosecco', 'Prosecco'], ['cava', 'Cava'], ['brut', 'Brut'], ['rose', 'Rosé'], ['moscato', 'Moscato']],
  party: [['tower', 'Tower'], ['pitcher', 'Pitcher'], ['bucket', 'Bucket'], ['fishbowl', 'Fishbowl']],
  'no-alcohol': [['sodas', 'Sodas'], ['juices', 'Juices & Aguas Frescas'], ['na-beer', 'Non-alcoholic Beer'], ['coffee-tea', 'Coffee & Tea']],
  tequila: [['blanco', 'Blanco'], ['reposado', 'Reposado'], ['anejo', 'Añejo'], ['extra-anejo', 'Extra Añejo'], ['cristalino', 'Cristalino']],
  mezcal: [['joven', 'Joven'], ['reposado', 'Reposado'], ['anejo', 'Añejo']],
  rum: [['white', 'White'], ['gold', 'Gold'], ['dark', 'Dark'], ['spiced', 'Spiced'], ['aged', 'Aged']],
  whiskey: [['american', 'American'], ['irish', 'Irish'], ['canadian', 'Canadian'], ['japanese', 'Japanese']],
  scotch: [['single-malt', 'Single Malt'], ['blended', 'Blended']],
  brandy: [['cognac', 'Cognac'], ['pisco', 'Pisco'], ['armagnac', 'Armagnac']],
  sake: [['junmai', 'Junmai'], ['ginjo', 'Ginjo'], ['daiginjo', 'Daiginjo'], ['nigori', 'Nigori']],
};
export const FR_TYPE_KEYS = [...new Set(Object.values(FR_TYPES).flat().map(([k]) => k))];
