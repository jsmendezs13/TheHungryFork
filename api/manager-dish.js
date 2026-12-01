// api/manager-dish.js
//
// The only way a dish can be changed from a browser.
//
// The dishes table itself stays read-only to the public key — there is no RLS
// policy letting anyone write to it, and there deliberately never will be.
// Every change comes through here, where the caller's role is checked against
// the database first and the list of columns they may touch is fixed in code.
//
// What a manager may NOT change, and why:
//   image, image_open  — photography is work Sebastian is paid for
//   slug               — it is in URLs and in the category routing
//   restaurant_id      — nobody moves a dish to another restaurant
//
// Allergens ARE editable here, which reverses an earlier decision. Locking
// them looked careful and was the opposite: a locked field stays empty, and an
// empty allergen list helps nobody. The restaurant is the only party that
// knows what is in the dish, so the restaurant declares it — as explicit
// checkboxes rather than free text, and labelled on the menu as the
// restaurant's own statement.
//
// r39 (Sebastian, 19 Oct): a drink has a kind (wine, cocktail, beer, or a
// spirit: gin, whiskey, tequila, vodka, rum, another) and may be the
// Bartender's Pick, one drink at a time. A dish's pairings are chosen from the
// restaurant's drinks: pair_wine_id one of its wines, pair_cocktail_id one of
// its cocktails. A price may be left empty (no price yet).
//
// r58 (Sebastian, 23 Nov 16:25, migration 42): a drink may have a Happy Hour
// price; the drinks that have one are the Happy Hour part of the drinks' menu.

import { makeLimiter, allow, keyFor } from './_lib/auth.js';
import { tasterIdFromRequest, loadAccess, canEditDishes, sb, accessProblem } from './_lib/roles.js';
import { TEXT_FIELDS, isAllergen, DRINK_KINDS, PAIRINGS, DRINK_PRICES, HAPPY_HOUR_PRICE, BOTTOMLESS_PRICE, MENUS, FR_CATEGORY_KEYS, FR_MADE_WITH, FR_TYPE_KEYS } from './_lib/dish-fields.js';
import { tellChange, describeDish } from './_lib/changes.js';     // r43: a notification to the owners and managers

// Generous, because a manager marking a busy Friday night sold out will click
// a lot. Tight enough that a stolen session cannot rewrite the whole menu.
const writeLimiter = makeLimiter({ requests: 80, window: '5 m', prefix: 'dish:write' });

// The lengths live in _lib/dish-fields.js, next to the allergen list.
const MAX = TEXT_FIELDS;

// Returns { ok, value } or { ok:false, error }.
function clean(field, raw) {
  // Allergens. Thirty plain booleans, and the reason this endpoint exists at
  // all: only the kitchen knows what is in the pan, so only the restaurant can
  // declare it. Ticking one is a statement by that restaurant, and the menu
  // labels it as such.
  if (isAllergen(field)) {
    if (typeof raw !== 'boolean') return { ok: false, error: 'Allergen values must be true or false.' };
    return { ok: true, value: raw };
  }

  if (field === 'is_hidden' || field === 'is_chefs_pick' || field === 'is_bartenders_pick') {
    if (typeof raw !== 'boolean') return { ok: false, error: field + ' must be true or false.' };
    return { ok: true, value: raw };
  }

  // The manager marks a dish sold out and it stays that way until they clear
  // it by hand — no automatic reset, so nothing returns to the menu unless a
  // person decides it is really available again. The column keeps its old name
  // but now reads as "sold out SINCE this moment"; null means available.
  if (field === 'sold_out') {
    if (typeof raw !== 'boolean') return { ok: false, error: 'sold_out must be true or false.' };
    return { ok: true, column: 'sold_out_until', value: raw ? new Date().toISOString() : null };
  }

  if (field === 'price' || DRINK_PRICES.includes(field) || field === HAPPY_HOUR_PRICE || field === BOTTOMLESS_PRICE) {   // r58: and the Happy Hour price; r78: the Bottomless price
    // r39: a dish may have no price yet (the menu then shows none). r40: the same for a drink's other prices.
    if (raw === null || (typeof raw === 'string' && raw.trim() === '')) return { ok: true, value: null };
    if (typeof raw !== 'number' && typeof raw !== 'string') return { ok: false, error: 'Price must be between 0 and 10000.' };   // r40: not true → $1
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0 || n > 10000) {
      return { ok: false, error: 'Price must be between 0 and 10000.' };
    }
    return { ok: true, value: Math.round(n * 100) / 100 };
  }

  // r72: which menu the dish is on (Menu, Brunch, Happy Hour only).
  if (field === 'menu') {
    if (!MENUS.includes(raw)) return { ok: false, error: 'Which menu: the Menu, the Brunch or the Happy Hour only?' };
    return { ok: true, value: raw };
  }

  // r39: the kind of a drink, and the pairings chosen from the drinks. Whether
  // the dish may have them is decided in the handler, which knows the dish.
  if (field === 'drink_kind') {
    if (raw === null || raw === '') return { ok: true, value: null };
    if (!DRINK_KINDS.includes(raw)) return { ok: false, error: 'Choose a kind of drink: wine, cocktail, classic, frozen, beer, shot, party drink, gin, whiskey, tequila, vodka, rum or another spirit.' };
    return { ok: true, value: raw };
  }
  if (Object.prototype.hasOwnProperty.call(PAIRINGS, field)) {
    if (raw === null || raw === '') return { ok: true, value: null };
    const n = Number(raw);
    if (!Number.isInteger(n) || n <= 0) return { ok: false, error: 'Which drink?' };
    return { ok: true, value: n };
  }

  if (Object.prototype.hasOwnProperty.call(MAX, field)) {
    if (raw === null) return { ok: true, value: null };
    if (typeof raw !== 'string') return { ok: false, error: field + ' must be text.' };
    const trimmed = raw.trim();
    if (trimmed.length > MAX[field]) {
      return { ok: false, error: `That ${field} is too long (limit ${MAX[field]} characters).` };
    }
    return { ok: true, value: trimmed.length ? trimmed : null };
  }

  return { ok: false, error: 'That field cannot be changed here.' };
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const tasterId = tasterIdFromRequest(req);
  if (!tasterId) return res.status(401).json({ error: 'Please log in again.' });

  if (!(await allow(writeLimiter, keyFor(tasterId), { failOpen: true }))) {
    return res.status(429).json({ error: 'Too many changes at once. Wait a moment and try again.' });
  }

  const { dishId, changes } = req.body || {};
  const id = Number(dishId);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Which dish?' });
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) {
    return res.status(400).json({ error: 'Nothing to change.' });
  }

  // The dish decides which restaurant is being touched — never the caller.
  // Taking restaurant_id from the request body would let a manager at one
  // restaurant edit a dish at another just by changing a number.
  // The whole row, not just the id — the change log needs the values as they
  // were before this request, and "peanuts true → false" is a different event
  // from "false → true".
  const found = await sb(`/dishes?id=eq.${id}&select=*`);
  if (!found.ok || !Array.isArray(found.data) || found.data.length === 0) {
    return res.status(404).json({ error: 'That dish no longer exists.' });
  }
  const before = found.data[0];
  const restaurantId = before.restaurant_id;

  const access = await loadAccess(tasterId, req);           // r43: req, so the session's device is checked
  const problem = accessProblem(access);
  if (problem) return res.status(problem.status).json({ error: problem.error, ...(problem.reason ? { reason: problem.reason } : {}) });

  if (!canEditDishes(access, restaurantId)) {
    // Same message whether the account was never a manager or was removed five
    // minutes ago — there is nothing useful to learn from the difference.
    return res.status(403).json({ error: 'You do not have permission to change this menu.' });
  }

  const patch = {};
  // 29 Nov 2026 (migration 51): the dish's kind in Fork's Rating's dish search. Only Seb's Analytics chooses it ('' = the
  // database picks it from the name again). It is not the restaurant's menu, so the restaurant is not told about it.
  let frOnly = false;
  if ('fr_category' in changes) {
    if (!access.isPlatformAdmin) return res.status(403).json({ error: "Only Seb's Analytics chooses a dish's kind on Fork's Rating." });
    if (!('fr_category' in before)) return res.status(409).json({ error: "The dish search on Fork's Rating is not set up yet: migration 51 has not been run." });
    const k = changes.fr_category === null ? '' : String(changes.fr_category).trim();
    // 30 Nov (migration 54): the kinds the database has now (the drinks' changed); this list if it can't be read
    const listed = await sb('/fr_categories?select=key');
    const keys = listed.ok && Array.isArray(listed.data) && listed.data.length ? listed.data.map((c) => c.key) : FR_CATEGORY_KEYS;
    if (k && !keys.includes(k)) return res.status(400).json({ error: 'That kind of dish is not on the list.' });
    patch.fr_category = k || null;
    patch.fr_category_set = !!k;
    delete changes.fr_category;
    frOnly = !Object.keys(changes).length;
  }
  // 30 Nov 2026 (migration 52): All you can eat on Fork's Rating — 'yes', 'no' or 'auto' (its name and description decide).
  // Only Seb's Analytics chooses it, and the restaurant is not told either.
  if ('fr_ayce' in changes) {
    if (!access.isPlatformAdmin) return res.status(403).json({ error: "Only Seb's Analytics chooses All you can eat on Fork's Rating." });
    if (!('fr_ayce' in before)) return res.status(409).json({ error: "All you can eat on Fork's Rating is not set up yet: migration 52 has not been run." });
    const v = String(changes.fr_ayce ?? 'auto').trim().toLowerCase();
    if (!['yes', 'no', 'auto'].includes(v)) return res.status(400).json({ error: 'All you can eat is yes, no or automatic.' });
    patch.fr_ayce = v === 'auto' ? null : v === 'yes';
    delete changes.fr_ayce;
    frOnly = !Object.keys(changes).length;
  }
  // 30 Nov 2026 (migration 54): what a drink is made with on Fork's Rating — a list of spirits (none is fine), or 'auto' (its
  // words decide). Only Seb's Analytics chooses it; the restaurant is not told.
  if ('fr_made_with' in changes) {
    if (!access.isPlatformAdmin) return res.status(403).json({ error: "Only Seb's Analytics chooses what a drink is made with on Fork's Rating." });
    if (!('fr_made_with' in before)) return res.status(409).json({ error: "Made with on Fork's Rating is not set up yet: migration 54 has not been run." });
    const v = changes.fr_made_with;
    if (v === 'auto' || v === null) patch.fr_made_with = null;
    else if (Array.isArray(v) && v.length <= FR_MADE_WITH.length && v.every((x) => FR_MADE_WITH.includes(x))) patch.fr_made_with = FR_MADE_WITH.filter((x) => v.includes(x));
    else return res.status(400).json({ error: 'Made with is a list of spirits from the list, or automatic.' });
    if (String(before.restaurant_category || '').trim().toLowerCase() !== 'drinks') return res.status(400).json({ error: 'Only a drink is made with a spirit.' });
    delete changes.fr_made_with;
    frOnly = !Object.keys(changes).length;
  }
  // 30 Nov 2026 (migration 54): a drink's style or type on Fork's Rating (Lager, Red, Tower… or Reposado under Tequila) —
  // one from the lists, 'none', or 'auto' (its words decide). Only Seb's Analytics chooses it; the restaurant is not told.
  if ('fr_type' in changes) {
    if (!access.isPlatformAdmin) return res.status(403).json({ error: "Only Seb's Analytics chooses a drink's style or type on Fork's Rating." });
    if (!('fr_type' in before)) return res.status(409).json({ error: "Styles and types on Fork's Rating are not set up yet: migration 54 has not been run." });
    const v = changes.fr_type == null ? 'auto' : String(changes.fr_type).trim().toLowerCase();
    if (v !== 'auto' && v !== 'none') {
      const listed = await sb('/fr_types?select=key');
      const keys = listed.ok && Array.isArray(listed.data) && listed.data.length ? listed.data.map((t) => t.key) : FR_TYPE_KEYS;
      if (!keys.includes(v)) return res.status(400).json({ error: 'That style or type is not on the list.' });
    }
    if (String(before.restaurant_category || '').trim().toLowerCase() !== 'drinks') return res.status(400).json({ error: 'Only a drink has a style or type.' });
    patch.fr_type = v === 'auto' ? null : v;
    delete changes.fr_type;
    frOnly = !Object.keys(changes).length;
  }
  for (const [field, raw] of Object.entries(changes)) {
    const result = clean(field, raw);
    if (!result.ok) return res.status(400).json({ error: result.error });
    patch[result.column || field] = result.value;
  }
  if (!Object.keys(patch).length) return res.status(400).json({ error: 'Nothing to change.' });

  // ── r39 (migration 26): drinks ──
  // A drink has a kind and may be the Bartender's Pick; a dish (not a drink)
  // has pairings, each one of this restaurant's drinks of the right kind.
  const DRINK_FIELDS = ['drink_kind', 'is_bartenders_pick', 'pair_wine_id', 'pair_cocktail_id'];
  if (DRINK_FIELDS.some((f) => f in patch) && !('drink_kind' in before)) {
    return res.status(409).json({ error: 'The drinks settings are not set up yet: migration 26 has not been run.' });
  }
  // r40 (migration 27): a drink's prices by the glass, the bottle, the shot and the mixed drink.
  if (DRINK_PRICES.some((f) => f in patch) && !('price_glass' in before)) {
    return res.status(409).json({ error: 'The drink prices are not set up yet: migration 27 has not been run.' });
  }
  // r40: Shot is a kind the database knows only from migration 27 on (its check lists the kinds).
  if (patch.drink_kind === 'shot' && !('price_glass' in before)) {
    return res.status(409).json({ error: 'Shots are not set up yet: migration 27 has not been run.' });
  }
  // r58 (migration 42): a drink's Happy Hour price.
  if (HAPPY_HOUR_PRICE in patch && !(HAPPY_HOUR_PRICE in before)) {
    return res.status(409).json({ error: 'The Happy Hour is not set up yet: migration 42 has not been run.' });
  }
  const isDrink = String(before.restaurant_category || '').trim().toLowerCase() === 'drinks';
  // r78 (migration 53): the Bottomless price — a drink of the Menu (a drink only on the Brunch is in it at its own price);
  // and Draft Beer, a kind of drink from migration 53 on
  if ((BOTTOMLESS_PRICE in patch || patch.drink_kind === 'draft') && !(BOTTOMLESS_PRICE in before)) {
    return res.status(409).json({ error: patch.drink_kind === 'draft' ? 'Draft Beer is not set up yet: migration 53 has not been run.' : 'The Bottomless is not set up yet: migration 53 has not been run.' });
  }
  if (patch[BOTTOMLESS_PRICE] != null) {
    if (!isDrink) return res.status(400).json({ error: 'Only a drink can be in the Bottomless.' });
    if ((('menu' in patch ? patch.menu : before.menu) || 'main') !== 'main') return res.status(400).json({ error: 'A drink only on the Brunch or only in the Happy Hour has one price: its own.' });
  }
  // r72 (Sebastian, 26 Nov: "the $6 tacos"; "add the option … to set an extra Happy Hour price"): food has a Happy Hour
  // price too. A dish with one is in the Happy Hour at that price.
  if (('menu' in patch || patch.drink_kind === 'classic') && !('menu' in before)) {
    if ('menu' in patch) return res.status(409).json({ error: 'The Brunch and the Happy Hour menus are not set up yet: migration 49 has not been run.' });
    return res.status(409).json({ error: 'Los Clásicos are not set up yet: migration 49 has not been run.' });
  }
  if (DRINK_PRICES.some((f) => f in patch && patch[f] !== null) && !isDrink) {
    return res.status(400).json({ error: 'Only a drink has prices by the glass, the bottle, the shot or the mixed drink.' });
  }
  if ('drink_kind' in patch && !isDrink) return res.status(400).json({ error: 'Only a drink has a kind of drink.' });
  if (patch.is_bartenders_pick === true && !isDrink) return res.status(400).json({ error: 'Only a drink can be the Bartender\'s Pick.' });
  if (patch.is_chefs_pick === true && isDrink) return res.status(400).json({ error: 'A drink can be the Bartender\'s Pick, not the Chef\'s Pick.' });
  for (const [field, kind] of Object.entries(PAIRINGS)) {
    if (!(field in patch)) continue;
    if (isDrink) return res.status(400).json({ error: 'A drink has no pairings.' });
    if (patch[field] === null) continue;
    const got = await sb(`/dishes?id=eq.${patch[field]}&select=id,restaurant_id,restaurant_category,drink_kind,is_hidden`);
    const drink = got.ok && Array.isArray(got.data) ? got.data[0] : null;
    if (!drink || Number(drink.restaurant_id) !== Number(restaurantId)) return res.status(404).json({ error: 'That drink is not on this menu. Reload the page.' });
    const fits = drink.drink_kind === kind || (kind === 'cocktail' && drink.drink_kind === 'frozen');      // r61: a frozen drink is a cocktail to pair
    if (String(drink.restaurant_category || '').trim().toLowerCase() !== 'drinks' || !fits) {
      return res.status(400).json({ error: kind === 'wine' ? 'The Sommelier\'s Recommendation must be one of your wines.' : 'The Suggested Cocktail must be one of your cocktails.' });
    }
  }

  // One Chef's Pick per restaurant. Clearing the others first means the menu
  // can never show two, whatever order the clicks arrive in.
  if (patch.is_chefs_pick === true) {
    const cleared = await sb(
      `/dishes?restaurant_id=eq.${restaurantId}&is_chefs_pick=eq.true&id=neq.${id}`,
      { method: 'PATCH', body: JSON.stringify({ is_chefs_pick: false }) }
    );
    if (!cleared.ok) return res.status(500).json({ error: 'Could not update the Chef\'s Pick.' });
  }

  // r39: one Bartender's Pick per restaurant, the same way.
  if (patch.is_bartenders_pick === true) {
    const cleared = await sb(
      `/dishes?restaurant_id=eq.${restaurantId}&is_bartenders_pick=eq.true&id=neq.${id}`,
      { method: 'PATCH', body: JSON.stringify({ is_bartenders_pick: false }) }
    );
    if (!cleared.ok) return res.status(500).json({ error: 'Could not update the Bartender\'s Pick.' });
  }

  const updated = await sb(`/dishes?id=eq.${id}`, {
    method: 'PATCH',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify(patch),
  });

  // r61: Frozen and Party drinks are kinds the database knows only from migration 44 on (its check lists the kinds).
  if (!updated.ok && updated.status === 400 && (patch.drink_kind === 'frozen' || patch.drink_kind === 'party')) {
    return res.status(409).json({ error: 'Frozen and Party drinks are not set up yet: migration 44 has not been run.' });
  }
  if (!updated.ok || !Array.isArray(updated.data) || updated.data.length === 0) {
    return res.status(500).json({ error: 'Could not save that change.' });
  }

  // ── The change log ──
  // Written after the change succeeded, and deliberately not allowed to fail
  // the request: a manager marking a dish sold out on a Friday night must not
  // be blocked because the logging table is unhappy. A missing log line is a
  // gap; a manager who cannot update the menu is an outage.
  //
  // Only fields that actually changed are recorded. Saving a form without
  // touching anything should not fill the log with noise.
  try {
    const rows = Object.entries(patch)
      .filter(([column]) => !column.startsWith('fr_'))           // Fork's Rating's kind is not the restaurant's menu
      .filter(([column, value]) => String(before[column] ?? '') !== String(value ?? ''))
      .map(([column, value]) => ({
        dish_id:         id,
        restaurant_id:   restaurantId,
        changed_by:      tasterId,
        changed_by_name: access.firstName || null,
        field:           column,
        old_value:       before[column] === null || before[column] === undefined ? null : String(before[column]),
        new_value:       value === null || value === undefined ? null : String(value),
      }));

    if (rows.length) {
      const logged = await sb('/dish_changes', { method: 'POST', body: JSON.stringify(rows) });
      if (!logged.ok) console.error('[manager-dish] change log write failed', logged.status);
    }
  } catch (e) {
    console.error('[manager-dish] change log threw', e?.message);
  }

  console.log('[manager-dish] taster', tasterId, 'dish', id, Object.keys(patch).join(','));
  if (frOnly) return res.status(200).json({ success: true, dish: updated.data[0] });
  const { fr_category: _frc, fr_category_set: _frs, fr_ayce: _fra, fr_made_with: _frm, fr_type: _frt, ...menuPatch } = patch;
  const what = describeDish(before, menuPatch);
  if (what) await tellChange(restaurantId, tasterId, what, { dish: id });
  return res.status(200).json({ success: true, dish: updated.data[0] });
}
