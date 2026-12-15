// api/_lib/inventory.js — the inventory (r90, migration 55).
//
// Sebastian, 9 Dec 2026: "add inventary system here … Start to count every ingredient". 13 Dec: option C (the tiles)
// with two kinds, Dishes and Ingredients; each dish's ingredients filled from the menu (inventory-fill.sql);
// filters for the ingredients. His answers (9 Dec): the team counts by hand; when something runs out only the
// managers are warned and the menu never changes by itself; owners and managers count, and the crew they tick.
//
// Two sides, as the Menu tab's Food | Drinks: the kitchen (the food) and the bar (the drinks).
//   An ingredient: where it is kept, its unit, how much to keep, when to warn (Low), its last count. Out = 0.
//   A dish (or drink): what it is made with (links), and for a dish made ahead, its portions (stock).
//   A dish is Out when a linked ingredient or its portions are out, Low when one is low, OK when what is counted is fine.
//
// Who: owners, managers and the platform admin see and change everything; crew whose own switch or position says
// "Counts the inventory" see it and save counts. Nobody else.
// Notifications: kind "inventory", owners and managers (push.js), when a count makes something Low or Out.
// Reached through api/reservations.js → staff.js with actions that start with "staff_inv_" (still twelve functions).

import { sb, LEVEL } from './roles.js';
import { notifyStaff, line } from './push.js';
import { tellChange } from './changes.js';
import { loadBooking } from './booking.js';

export const UNITS = ['lb', 'oz', 'kg', 'g', 'gal', 'qt', 'l', 'ml', 'each', 'dozen', 'case', 'box', 'bag', 'bunch', 'pack', 'jar',
                      'bottle', 'can', 'keg', 'tray', 'portion'];
export const DISH_UNITS = ['portion', 'each', 'tray', 'bottle', 'can', 'keg'];
export const PLACES = { kitchen: ['Walk-in cooler', 'Freezer', 'Dry storage'], bar: ['Bar', 'Liquor storage', 'Beer cooler', 'Keg cooler'] };
const NOT_READY = { error: 'Inventory is not set up yet: migration 55 has not been run.', reason: 'migration' };
const MAX_QTY = 100000;
const MAX_COUNT_ROWS = 600;
const ITEM_COLS = 'id,side,name,place,unit,keep_qty,warn_qty,qty,counted_at,counted_name,from_menu,created_at';
const STOCK_COLS = 'dish_id,unit,keep_qty,warn_qty,qty,counted_at,counted_name';
const DISH_COLS = 'id,name,restaurant_category,drink_kind,menu,is_hidden,image,image_open,sort_order';

// ── small helpers ────────────────────────────────────────────────────────────────
const cleanSide = (v) => (v === 'bar' || v === 'drinks' ? 'bar' : v === 'kitchen' || v === 'food' ? 'kitchen' : null);
export const isDrink = (d) => d.restaurant_category === 'drinks' || (d.drink_kind !== null && d.drink_kind !== undefined && d.drink_kind !== '');
const sideOfDish = (d) => (isDrink(d) ? 'bar' : 'kitchen');
const num = (v) => (v === null || v === undefined ? null : Number(v));
// a quantity typed by a person: a number 0 … 100000 with at most two decimals (a comma is fine), or null for empty
export function cleanQty(v, { allowNull = true } = {}) {
  if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) return allowNull ? null : undefined;
  const n = typeof v === 'number' ? v : Number(String(v).trim().replace(',', '.'));
  if (!Number.isFinite(n) || n < 0 || n > MAX_QTY) return undefined;
  return Math.round(n * 100) / 100;
}
export function cleanName(v) {
  const s = String(v ?? '').replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length >= 1 && s.length <= 60 ? s : null;
}
function cleanPlace(v) {
  const s = String(v ?? '').replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length <= 40 ? s : null;
}
const fmt = (n) => (n === null || n === undefined ? '' : String(Math.round(Number(n) * 100) / 100));
export const amount = (q, unit) => {
  if (q === null || q === undefined) return '';
  const plural = Number(q) !== 1 && ['each', 'lb', 'oz', 'kg', 'g', 'gal', 'qt', 'l', 'ml'].indexOf(unit) < 0;
  const u = unit === 'each' ? '' : unit === 'dozen' ? 'dozen' : unit + (plural ? (unit === 'box' || unit === 'bunch' ? 'es' : 's') : '');
  return (fmt(q) + (u ? ' ' + u : '')).trim();
};

// Out / Low / OK / not counted yet ('new')
export function stateOf(row) {
  const q = num(row.qty);
  if (q === null) return 'new';
  if (q <= 0) return 'out';
  const w = num(row.warn_qty);
  if (w !== null && q <= w) return 'low';
  return 'ok';
}
const RANK = { out: 3, low: 2, ok: 1, new: 0, none: 0 };

// A dish: Out or Low because of what it is made with or its portions; OK when what is counted is fine; 'none' when
// nothing about it is counted yet (or it is made with nothing the inventory knows).
export function dishState(dishId, linksByDish, itemsById, stock) {
  const why = [];
  let state = 'none';
  const lift = (s) => { if (RANK[s] > RANK[state] || (state === 'none' && s === 'ok')) state = s; };
  const st = stock ? stateOf(stock) : null;
  if (st && st !== 'new') { lift(st); if (st === 'out' || st === 'low') why.push({ kind: 'portions', state: st, qty: num(stock.qty), unit: stock.unit }); }
  (linksByDish[dishId] || []).forEach((id) => {
    const it = itemsById[id];
    if (!it) return;
    const s = stateOf(it);
    if (s === 'new') return;
    lift(s);
    if (s === 'out' || s === 'low') why.push({ kind: 'item', itemId: Number(it.id), name: it.name, state: s, qty: num(it.qty), unit: it.unit });
  });
  why.sort((a, b) => RANK[b.state] - RANK[a.state]);
  return { state, why };
}

// ── who is asking ────────────────────────────────────────────────────────────────
async function who(res, tasterId, body, req, h, { edit = false } = {}) {
  const g = await h.gate(res, tasterId, body.restaurantId, LEVEL.crew, req);
  if (!g) return null;
  let canCount = g.level >= LEVEL.manager;
  if (!canCount) {
    const r = await sb(`/restaurant_roles?taster_id=eq.${Number(tasterId)}&restaurant_id=eq.${g.rid}&select=own_count,position_id`);
    if (!r.ok && r.status === 400) { res.status(409).json(NOT_READY); return null; }
    const rows = r.ok && Array.isArray(r.data) ? r.data : [];
    canCount = rows.some((x) => x.own_count === true);
    const posIds = rows.map((x) => Number(x.position_id)).filter((n) => Number.isInteger(n) && n > 0);
    if (!canCount && posIds.length) {
      const p = await sb(`/staff_positions?id=in.(${posIds.join(',')})&archived_at=is.null&select=can_count`);
      canCount = p.ok && Array.isArray(p.data) && p.data.some((x) => x.can_count === true);
    }
  }
  if (!canCount) { res.status(403).json({ error: 'Only managers, and the crew a manager lets count, can see the inventory.' }); return null; }
  const canEdit = g.level >= LEVEL.manager;
  if (edit && !canEdit) { res.status(403).json({ error: 'Only a manager can change the inventory. You can count it.' }); return null; }
  return { ...g, tasterId: Number(tasterId), canCount, canEdit };
}

async function firstName(tasterId) {
  const t = await sb(`/tasters?id=eq.${Number(tasterId)}&select=first_name,username`);
  const row = t.ok && Array.isArray(t.data) && t.data[0] ? t.data[0] : null;
  return row ? (String(row.first_name || '').trim().split(/\s+/)[0] || row.username || 'Someone') : 'Someone';
}
async function restaurantName(rid) {
  const r = await sb(`/restaurants?id=eq.${rid}&select=name`);
  return r.ok && Array.isArray(r.data) && r.data[0] ? r.data[0].name : 'The restaurant';
}

// the restaurant's time zone, for "Last count: Sat, Dec 12 · 11:40 PM" on the page
async function zoneOf(rid) {
  try { const b = await loadBooking(rid); return (b && b.settings && b.settings.timezone) || 'America/New_York'; } catch (e) { return 'America/New_York'; }
}

// Everything one side needs: its ingredients, its dishes, the links, the portions.
async function loadSide(rid, side) {
  const [items, dishes, links, stock] = await Promise.all([
    sb(`/inv_items?restaurant_id=eq.${rid}&side=eq.${side}&archived_at=is.null&select=${ITEM_COLS}&order=name.asc&limit=3000`),
    sb(`/dishes?restaurant_id=eq.${rid}&select=${DISH_COLS}&order=sort_order.asc,id.asc&limit=3000`),
    sb(`/inv_links?restaurant_id=eq.${rid}&select=dish_id,item_id&limit=20000`),
    sb(`/inv_dish_stock?restaurant_id=eq.${rid}&select=${STOCK_COLS}&limit=3000`),
  ]);
  if (!items.ok && (items.status === 404 || items.status === 400)) return { notReady: true };
  if (!items.ok || !dishes.ok || !links.ok || !stock.ok || ![items, dishes, links, stock].every((x) => Array.isArray(x.data))) {
    return { error: 'Could not read the inventory (the database answered ' + [items, dishes, links, stock].map((x) => x.status).find((s) => s >= 400) + ').' };
  }
  const itemsById = {};
  items.data.forEach((i) => { itemsById[i.id] = i; });
  const sideDishes = dishes.data.filter((d) => sideOfDish(d) === side);
  const dishIds = new Set(sideDishes.map((d) => Number(d.id)));
  const linksByDish = {}, linksByItem = {};
  links.data.forEach((l) => {
    if (!itemsById[l.item_id] || !dishIds.has(Number(l.dish_id))) return;
    (linksByDish[l.dish_id] = linksByDish[l.dish_id] || []).push(Number(l.item_id));
    (linksByItem[l.item_id] = linksByItem[l.item_id] || []).push(Number(l.dish_id));
  });
  const stockByDish = {};
  stock.data.forEach((s) => { if (dishIds.has(Number(s.dish_id))) stockByDish[s.dish_id] = s; });
  return { items: items.data, itemsById, dishes: sideDishes, linksByDish, linksByItem, stockByDish };
}

function dressItem(i, linksByItem) {
  return { id: Number(i.id), name: i.name, place: i.place || '', unit: i.unit, keep: num(i.keep_qty), warn: num(i.warn_qty), qty: num(i.qty),
    countedAt: i.counted_at || null, countedBy: i.counted_name || null, state: stateOf(i), fromMenu: !!i.from_menu,
    addedAt: i.created_at || null, dishIds: (linksByItem[i.id] || []).slice() };
}
function dressDish(d, L) {
  const s = L.stockByDish[d.id] || null;
  const ds = dishState(d.id, L.linksByDish, L.itemsById, s);
  return { id: Number(d.id), name: d.name, category: d.restaurant_category || '', kind: d.drink_kind || null, menu: d.menu || 'main',
    hidden: !!d.is_hidden, image: d.image || d.image_open || null, itemIds: (L.linksByDish[d.id] || []).slice(),
    stock: s ? { unit: s.unit, keep: num(s.keep_qty), warn: num(s.warn_qty), qty: num(s.qty), countedAt: s.counted_at || null,
                 countedBy: s.counted_name || null, state: stateOf(s) } : null,
    state: ds.state, why: ds.why };
}
function summaryOf(items, dishes) {
  const z = () => ({ out: 0, low: 0, ok: 0, new: 0, none: 0 });
  const it = z(), di = z();
  items.forEach((i) => { it[i.state] += 1; });
  dishes.filter((d) => !d.hidden).forEach((d) => { di[d.state] += 1; });
  let last = null;
  items.forEach((i) => { if (i.countedAt && (!last || i.countedAt > last.at)) last = { at: i.countedAt, by: i.countedBy }; });
  dishes.forEach((d) => { if (d.stock && d.stock.countedAt && (!last || d.stock.countedAt > last.at)) last = { at: d.stock.countedAt, by: d.stock.countedBy }; });
  return { items: it, dishes: di, last };
}

// ── staff_inv_get: one side, all of it ───────────────────────────────────────────
export async function invGet(req, res, body, tasterId, h) {
  const w = await who(res, tasterId, body, req, h);
  if (!w) return;
  const side = cleanSide(body.side) || 'kitchen';
  const L = await loadSide(w.rid, side);
  if (L.notReady) return res.status(409).json(NOT_READY);
  if (L.error) return res.status(502).json({ error: L.error });
  const items = L.items.map((i) => dressItem(i, L.linksByItem));
  const dishes = L.dishes.map((d) => dressDish(d, L));
  const places = [...new Set(PLACES[side].concat(items.map((i) => i.place).filter(Boolean)))];
  return res.status(200).json({ success: true, ready: true, side, canEdit: w.canEdit, canCount: w.canCount, timezone: await zoneOf(w.rid),
    units: UNITS, dishUnits: DISH_UNITS, places, items, dishes, summary: summaryOf(items, dishes) });
}

// ── staff_inv_summary: both sides' tiles (the Menu tab's card) ───────────────────
export async function invSummary(req, res, body, tasterId, h) {
  const w = await who(res, tasterId, body, req, h);
  if (!w) return;
  const out = {};
  for (const side of ['kitchen', 'bar']) {
    const L = await loadSide(w.rid, side);
    if (L.notReady) return res.status(409).json(NOT_READY);
    if (L.error) return res.status(502).json({ error: L.error });
    const items = L.items.map((i) => dressItem(i, L.linksByItem));
    out[side] = summaryOf(items, L.dishes.map((d) => dressDish(d, L)));
    out[side].itemCount = items.length;
  }
  return res.status(200).json({ success: true, ready: true, canEdit: w.canEdit, canCount: w.canCount, timezone: await zoneOf(w.rid),
    kitchen: out.kitchen, bar: out.bar });
}

// ── staff_inv_item_save: add or change an ingredient (managers) ──────────────────
export async function invItemSave(req, res, body, tasterId, h) {
  const w = await who(res, tasterId, body, req, h, { edit: true });
  if (!w) return;
  const id = body.id === undefined || body.id === null ? null : Number(body.id);
  if (id !== null && !(Number.isInteger(id) && id > 0)) return res.status(400).json({ error: 'Which ingredient?' });
  const name = cleanName(body.name);
  if (!name) return res.status(400).json({ error: 'Write the ingredient\'s name (up to 60 letters).' });
  const place = cleanPlace(body.place);
  if (place === null) return res.status(400).json({ error: 'Where it is kept: up to 40 letters.' });
  if (!UNITS.includes(body.unit)) return res.status(400).json({ error: 'Choose how it is counted (lb, case, bottle…).' });
  const keep = cleanQty(body.keep), warn = cleanQty(body.warn);
  if (keep === undefined || warn === undefined) return res.status(400).json({ error: 'Keep in stock and Warn me at: a number from 0 to 100,000.' });
  if (keep !== null && warn !== null && warn > keep) return res.status(400).json({ error: '"Warn me at" can\'t be more than "Keep in stock".' });

  let before = null, side;
  if (id) {
    const got = await sb(`/inv_items?id=eq.${id}&restaurant_id=eq.${w.rid}&archived_at=is.null&select=${ITEM_COLS}`);
    if (!got.ok && (got.status === 404 || got.status === 400)) return res.status(409).json(NOT_READY);
    before = got.ok && Array.isArray(got.data) ? got.data[0] : null;
    if (!before) return res.status(404).json({ error: 'That ingredient is not there any more.' });
    side = before.side;
  } else {
    side = cleanSide(body.side);
    if (!side) return res.status(400).json({ error: 'Kitchen or bar?' });
  }
  // what it is used in (optional): the dishes of the same side, checked before anything is saved
  let dishIds = null;
  if (Array.isArray(body.dishIds)) {
    const ok = await sideDishIds(w.rid, side, body.dishIds);
    if (ok.error) return res.status(ok.status || 400).json({ error: ok.error });
    dishIds = ok.ids;
  }
  const fields = { name, place, unit: body.unit, keep_qty: keep, warn_qty: warn };
  const saved = id
    ? await sb(`/inv_items?id=eq.${id}&restaurant_id=eq.${w.rid}`, { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify(fields) })
    : await sb('/inv_items', { method: 'POST', headers: { Prefer: 'return=representation' },
        body: JSON.stringify({ ...fields, restaurant_id: w.rid, side, created_by: w.tasterId }) });
  if (!saved.ok && saved.status === 409) return res.status(409).json({ error: `There is already an ingredient called "${name}" in the ${side === 'bar' ? 'bar' : 'kitchen'}.` });
  if (!saved.ok && (saved.status === 404)) return res.status(409).json(NOT_READY);
  if (!saved.ok || !Array.isArray(saved.data) || !saved.data[0]) return res.status(502).json({ error: 'Could not save the ingredient (the database answered ' + saved.status + ').' });
  const row = saved.data[0];

  if (dishIds) {
    const r = await setItemDishes(w.rid, row, dishIds);
    if (r.error) return res.status(r.status || 400).json({ error: r.error });
  }
  const side_ = side === 'bar' ? 'bar' : 'kitchen';
  if (!before) await tellChange(w.rid, w.tasterId, `added ${name} to the ${side_} inventory`, { go: 'menu' });
  else {
    const ch = [];
    if (before.name !== name) ch.push(`renamed ${before.name} → ${name}`);
    if (num(before.keep_qty) !== keep) ch.push(`keep ${amount(before.keep_qty, before.unit) || 'not set'} → ${amount(keep, body.unit) || 'not set'}`);
    if (num(before.warn_qty) !== warn) ch.push(`warn at ${amount(before.warn_qty, before.unit) || 'not set'} → ${amount(warn, body.unit) || 'not set'}`);
    if ((before.place || '') !== place) ch.push(`kept in ${place || 'no place'}`);
    if (before.unit !== body.unit) ch.push(`counted in ${body.unit}`);
    if (ch.length) await tellChange(w.rid, w.tasterId, `changed ${name} in the inventory: ${ch.join(', ')}`, { go: 'menu' });
  }
  return res.status(200).json({ success: true, id: Number(row.id) });
}

async function sideDishIds(rid, side, ids) {
  const want = [...new Set((Array.isArray(ids) ? ids : []).map(Number))].filter((n) => Number.isInteger(n) && n > 0);
  if (want.length > 2000) return { error: 'Too many dishes.' };
  if (!want.length) return { ids: [] };
  const got = await sb(`/dishes?restaurant_id=eq.${rid}&id=in.(${want.join(',')})&select=id,restaurant_category,drink_kind`);
  if (!got.ok || !Array.isArray(got.data)) return { error: 'Could not read the dishes.', status: 502 };
  if (got.data.length !== want.length || got.data.some((d) => sideOfDish(d) !== side)) {
    return { error: side === 'bar' ? 'A bar ingredient goes with drinks only.' : 'A kitchen ingredient goes with dishes only.' };
  }
  return { ids: want };
}
async function setItemDishes(rid, item, dishIds) {
  const ok = await sideDishIds(rid, item.side, dishIds);
  if (ok.error) return ok;
  const del = await sb(`/inv_links?item_id=eq.${Number(item.id)}&restaurant_id=eq.${rid}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
  if (!del.ok) return { error: 'Could not save what it is used in.', status: 502 };
  if (ok.ids.length) {
    const add = await sb('/inv_links', { method: 'POST', headers: { Prefer: 'return=minimal' },
      body: JSON.stringify(ok.ids.map((d) => ({ dish_id: d, item_id: Number(item.id), restaurant_id: rid }))) });
    if (!add.ok) return { error: 'Could not save what it is used in.', status: 502 };
  }
  return { ok: true };
}

// ── staff_inv_item_remove: take an ingredient out (managers; its counts are kept) ──
export async function invItemRemove(req, res, body, tasterId, h) {
  const w = await who(res, tasterId, body, req, h, { edit: true });
  if (!w) return;
  const id = Number(body.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Which ingredient?' });
  const got = await sb(`/inv_items?id=eq.${id}&restaurant_id=eq.${w.rid}&archived_at=is.null&select=id,name,side`);
  if (!got.ok && (got.status === 404 || got.status === 400)) return res.status(409).json(NOT_READY);
  const row = got.ok && Array.isArray(got.data) ? got.data[0] : null;
  if (!row) return res.status(404).json({ error: 'That ingredient is not there any more.' });
  const gone = await sb(`/inv_items?id=eq.${id}&restaurant_id=eq.${w.rid}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({ archived_at: new Date().toISOString() }) });
  if (!gone.ok) return res.status(502).json({ error: 'Could not take it out (the database answered ' + gone.status + ').' });
  await sb(`/inv_links?item_id=eq.${id}&restaurant_id=eq.${w.rid}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
  await tellChange(w.rid, w.tasterId, `took ${row.name} out of the ${row.side === 'bar' ? 'bar' : 'kitchen'} inventory`, { go: 'menu' });
  return res.status(200).json({ success: true });
}

// ── staff_inv_links_save: what a dish is made with (managers) ────────────────────
export async function invLinksSave(req, res, body, tasterId, h) {
  const w = await who(res, tasterId, body, req, h, { edit: true });
  if (!w) return;
  const dishId = Number(body.dishId);
  if (!Number.isInteger(dishId) || dishId < 1) return res.status(400).json({ error: 'Which dish?' });
  const dish = await sb(`/dishes?id=eq.${dishId}&restaurant_id=eq.${w.rid}&select=id,name,restaurant_category,drink_kind`);
  const d = dish.ok && Array.isArray(dish.data) ? dish.data[0] : null;
  if (!d) return res.status(404).json({ error: 'That dish is not on this menu.' });
  const side = sideOfDish(d);
  const want = [...new Set((Array.isArray(body.itemIds) ? body.itemIds : []).map(Number))].filter((n) => Number.isInteger(n) && n > 0);
  if (want.length > 200) return res.status(400).json({ error: 'Too many ingredients for one dish.' });
  let names = [];
  if (want.length) {
    const it = await sb(`/inv_items?restaurant_id=eq.${w.rid}&id=in.(${want.join(',')})&archived_at=is.null&select=id,side,name`);
    if (!it.ok && (it.status === 404 || it.status === 400)) return res.status(409).json(NOT_READY);
    if (!it.ok || !Array.isArray(it.data) || it.data.length !== want.length) return res.status(400).json({ error: 'One of those ingredients is not there any more.' });
    if (it.data.some((x) => x.side !== side)) return res.status(400).json({ error: side === 'bar' ? 'A drink is made with bar ingredients.' : 'A dish is made with kitchen ingredients.' });
    names = it.data.map((x) => x.name).sort((a, b) => a.localeCompare(b));
  }
  const before = await sb(`/inv_links?dish_id=eq.${dishId}&restaurant_id=eq.${w.rid}&select=item_id`);
  if (!before.ok && (before.status === 404 || before.status === 400)) return res.status(409).json(NOT_READY);
  const had = new Set((before.ok && Array.isArray(before.data) ? before.data : []).map((x) => Number(x.item_id)));
  const del = await sb(`/inv_links?dish_id=eq.${dishId}&restaurant_id=eq.${w.rid}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
  if (!del.ok) return res.status(502).json({ error: 'Could not save (the database answered ' + del.status + ').' });
  if (want.length) {
    const add = await sb('/inv_links', { method: 'POST', headers: { Prefer: 'return=minimal' },
      body: JSON.stringify(want.map((i) => ({ dish_id: dishId, item_id: i, restaurant_id: w.rid, from_menu: false }))) });
    if (!add.ok) return res.status(502).json({ error: 'Could not save (the database answered ' + add.status + ').' });
  }
  const changed = want.length !== had.size || want.some((i) => !had.has(i));
  if (changed) await tellChange(w.rid, w.tasterId, `changed what ${d.name} is made with (${want.length ? line(names.join(', '), 90) : 'nothing'})`, { go: 'menu' });
  return res.status(200).json({ success: true });
}

// ── staff_inv_stock_save: a dish counted by portions, or not (managers) ──────────
export async function invStockSave(req, res, body, tasterId, h) {
  const w = await who(res, tasterId, body, req, h, { edit: true });
  if (!w) return;
  const dishId = Number(body.dishId);
  if (!Number.isInteger(dishId) || dishId < 1) return res.status(400).json({ error: 'Which dish?' });
  const dish = await sb(`/dishes?id=eq.${dishId}&restaurant_id=eq.${w.rid}&select=id,name`);
  const d = dish.ok && Array.isArray(dish.data) ? dish.data[0] : null;
  if (!d) return res.status(404).json({ error: 'That dish is not on this menu.' });
  if (body.on !== true) {
    const del = await sb(`/inv_dish_stock?dish_id=eq.${dishId}&restaurant_id=eq.${w.rid}`, { method: 'DELETE', headers: { Prefer: 'return=representation' } });
    if (!del.ok && (del.status === 404 || del.status === 400)) return res.status(409).json(NOT_READY);
    if (!del.ok) return res.status(502).json({ error: 'Could not save (the database answered ' + del.status + ').' });
    if (Array.isArray(del.data) && del.data.length) await tellChange(w.rid, w.tasterId, `stopped counting ${d.name} by portions`, { go: 'menu' });
    return res.status(200).json({ success: true });
  }
  const unit = DISH_UNITS.includes(body.unit) ? body.unit : 'portion';
  const keep = cleanQty(body.keep), warn = cleanQty(body.warn);
  if (keep === undefined || warn === undefined) return res.status(400).json({ error: 'Keep and Warn me at: a number from 0 to 100,000.' });
  if (keep !== null && warn !== null && warn > keep) return res.status(400).json({ error: '"Warn me at" can\'t be more than "Keep".' });
  const was = await sb(`/inv_dish_stock?dish_id=eq.${dishId}&select=${STOCK_COLS}`);
  if (!was.ok && (was.status === 404 || was.status === 400)) return res.status(409).json(NOT_READY);
  const prev = was.ok && Array.isArray(was.data) ? was.data[0] : null;
  const saved = prev
    ? await sb(`/inv_dish_stock?dish_id=eq.${dishId}&restaurant_id=eq.${w.rid}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ unit, keep_qty: keep, warn_qty: warn, updated_at: new Date().toISOString() }) })
    : await sb('/inv_dish_stock', { method: 'POST', headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ dish_id: dishId, restaurant_id: w.rid, unit, keep_qty: keep, warn_qty: warn }) });
  if (!saved.ok) return res.status(502).json({ error: 'Could not save (the database answered ' + saved.status + ').' });
  if (!prev) await tellChange(w.rid, w.tasterId, `started counting ${d.name} by ${unit === 'each' ? 'pieces' : unit + 's'}`, { go: 'menu' });
  else if (num(prev.keep_qty) !== keep || num(prev.warn_qty) !== warn || prev.unit !== unit) {
    await tellChange(w.rid, w.tasterId, `changed ${d.name}'s portions: keep ${amount(keep, unit) || 'not set'}, warn at ${amount(warn, unit) || 'not set'}`, { go: 'menu' });
  }
  return res.status(200).json({ success: true });
}

// ── staff_inv_count_save: a count (managers, and crew who count) ─────────────────
// items: [{ id, qty }], dishes: [{ id, qty }] — what was counted now; what wasn't keeps its last number.
export async function invCountSave(req, res, body, tasterId, h) {
  const w = await who(res, tasterId, body, req, h);
  if (!w) return;
  const side = cleanSide(body.side);
  if (!side) return res.status(400).json({ error: 'Kitchen or bar?' });
  const items = Array.isArray(body.items) ? body.items : [], dishes = Array.isArray(body.dishes) ? body.dishes : [];
  if (!items.length && !dishes.length) return res.status(400).json({ error: 'Nothing was counted.' });
  if (items.length + dishes.length > MAX_COUNT_ROWS) return res.status(400).json({ error: 'Too many at once.' });
  const want = (list) => {
    const out = new Map();
    for (const x of list) {
      const id = Number(x && x.id), q = cleanQty(x && x.qty, { allowNull: false });
      if (!Number.isInteger(id) || id < 1 || q === undefined || q === null) return null;
      out.set(id, q);
    }
    return out;
  };
  const wi = want(items), wd = want(dishes);
  if (!wi || !wd) return res.status(400).json({ error: 'Each count is a number from 0 to 100,000.' });

  const L = await loadSide(w.rid, side);
  if (L.notReady) return res.status(409).json(NOT_READY);
  if (L.error) return res.status(502).json({ error: L.error });
  for (const id of wi.keys()) if (!L.itemsById[id]) return res.status(404).json({ error: 'One of those ingredients is not there any more. Open Inventory again.' });
  for (const id of wd.keys()) if (!L.stockByDish[id]) return res.status(404).json({ error: 'One of those dishes is not counted by portions any more. Open Inventory again.' });

  const beforeItems = {}, beforeDishes = {};
  L.items.forEach((i) => { beforeItems[i.id] = stateOf(i); });
  L.dishes.forEach((d) => { beforeDishes[d.id] = dishState(d.id, L.linksByDish, L.itemsById, L.stockByDish[d.id] || null).state; });

  const at = new Date().toISOString();
  const name = await firstName(w.tasterId);
  const log = [];
  const jobs = [];
  for (const [id, q] of wi) {
    const it = L.itemsById[id];
    log.push({ restaurant_id: w.rid, item_id: id, what: it.name, unit: it.unit, qty: q, before_qty: num(it.qty), at, by_id: w.tasterId, by_name: name });
    jobs.push(() => sb(`/inv_items?id=eq.${id}&restaurant_id=eq.${w.rid}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ qty: q, counted_at: at, counted_by: w.tasterId, counted_name: name }) }));
    it.qty = q; it.counted_at = at; it.counted_name = name;
  }
  const dishName = {};
  L.dishes.forEach((d) => { dishName[d.id] = d.name; });
  for (const [id, q] of wd) {
    const s = L.stockByDish[id];
    log.push({ restaurant_id: w.rid, dish_id: id, what: dishName[id] || 'A dish', unit: s.unit, qty: q, before_qty: num(s.qty), at, by_id: w.tasterId, by_name: name });
    jobs.push(() => sb(`/inv_dish_stock?dish_id=eq.${id}&restaurant_id=eq.${w.rid}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ qty: q, counted_at: at, counted_by: w.tasterId, counted_name: name, updated_at: at }) }));
    s.qty = q; s.counted_at = at; s.counted_name = name;
  }
  let failed = 0;
  for (let i = 0; i < jobs.length; i += 20) {
    const done = await Promise.all(jobs.slice(i, i + 20).map((f) => f()));
    failed += done.filter((r) => !r.ok).length;
  }
  const kept = await sb('/inv_counts', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(log) });
  if (!kept.ok) console.error('[inventory] the count history was not kept', kept.status);
  if (failed) return res.status(502).json({ error: `${failed} of the ${jobs.length} counts could not be saved. Try Save the count again.` });

  // what is newly Low or Out → the owners and the managers (not the person who counted)
  const worse = (b, a) => (a === 'out' && b !== 'out') || (a === 'low' && b !== 'low' && b !== 'out');
  const outItems = [], lowItems = [];
  L.items.forEach((i) => {
    const a = stateOf(i);
    if (!worse(beforeItems[i.id], a)) return;
    const used = (L.linksByItem[i.id] || []).map((d) => dishName[d]).filter(Boolean);
    (a === 'out' ? outItems : lowItems).push({ name: i.name, used });
  });
  const outDishes = [], lowDishes = [];
  L.dishes.forEach((d) => {
    const s = L.stockByDish[d.id];
    if (!s || !wd.has(Number(d.id))) return;
    const a = stateOf(s), b = beforeDishes[d.id];
    if (worse(b === 'none' ? 'new' : b, a)) (a === 'out' ? outDishes : lowDishes).push({ name: d.name, used: [] });
  });
  let told = 0;
  const outs = outDishes.concat(outItems), lows = lowDishes.concat(lowItems);
  if (outs.length || lows.length) {
    const said = (list, word) => {
      if (!list.length) return '';
      const first = list[0], more = list.length - 1;
      const used = first.used.length ? ` (used in ${first.used[0]}${first.used.length > 1 ? ' +' + (first.used.length - 1) : ''})` : '';
      return more ? `${first.name}${used} and ${more} more are ${word}.` : `${first.name}${used} is ${word}.`;
    };
    const text = `${name}'s count: ` + [said(outs, 'out'), said(lows, 'low')].filter(Boolean).join(' ');
    told = await notifyStaff(w.rid, 'inventory', {
      title: `${await restaurantName(w.rid)} · Inventory`, body: line(text, 170), url: `/manager#go=menu&at=${w.rid}`,
      tag: `inventory-${w.rid}-${Date.now()}`,
    }, { except: w.tasterId });
  }
  return res.status(200).json({ success: true, saved: jobs.length, out: outs.length, low: lows.length, told });
}
