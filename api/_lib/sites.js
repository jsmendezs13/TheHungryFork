// sites.js — which restaurant a website address belongs to (Havana Social, 19 Nov 2026).
// The same list as /site.js (the pages). One Vercel project serves every restaurant's website;
// the address the guest typed says which one. Used only when a request doesn't say its restaurant.
const HOSTS = {
  'thehungryfork.fun': 1, 'www.thehungryfork.fun': 1,
  'havana-social.vercel.app': 2, 'havanasocialnyc.com': 2, 'www.havanasocialnyc.com': 2,
};
export function siteRestaurant(req) {
  const h = req && req.headers ? String(req.headers['x-forwarded-host'] || req.headers.host || '') : '';
  return HOSTS[h.toLowerCase().replace(/:\d+$/, '')] || 1;
}
// r60 (24 Nov 2026, Sebastian: "they need to be separate"): the restaurant whose website this request comes from,
// so each website shows and runs only its own restaurant (the Manager page, the bell, the messages, the login code).
// One of our addresses says it. Anywhere else (the test bench, a preview address) the page says it: site.js sends
// X-HF-Site with every request. null when nobody says (an old page, a script): then nothing is narrowed.
// It only ever narrows: what a person may do still comes from their roles (roles.js).
export function siteScope(req) {
  const h = req && req.headers ? String(req.headers['x-forwarded-host'] || req.headers.host || '').toLowerCase().replace(/:\d+$/, '') : '';
  if (HOSTS[h]) return HOSTS[h];
  const v = Number(req && req.headers ? req.headers['x-hf-site'] : NaN);
  return Number.isInteger(v) && v > 0 && v < 100000 ? v : null;
}
// The website's own address when it is one of ours (for links and QR codes), else ''.
export function siteHost(req) {
  const h = req && req.headers ? String(req.headers['x-forwarded-host'] || req.headers.host || '').toLowerCase().replace(/:\d+$/, '') : '';
  return HOSTS[h] ? h : '';
}

// r72 (27 Nov 2026, the check of both websites): each restaurant's own website, for the links in its emails, QR codes and
// calendar files when its settings don't have site_url — never The Hungry Fork's for another restaurant.
const SITE_URLS = { 1: 'https://thehungryfork.fun', 2: 'https://havana-social.vercel.app' };
export function siteUrlOf(settings, rid) {
  const saved = settings && settings.site_url ? String(settings.site_url).trim().replace(/\/+$/, '') : '';
  if (saved) return saved;
  const id = Number(rid != null ? rid : settings && settings.restaurant_id);
  return SITE_URLS[id] || SITE_URLS[1];
}
// Its name on Instagram and TikTok (the examples in the Manager's messages)
const HANDLES = { 1: 'thehungryfork', 2: 'havanasocialnyc' };
export const handleOf = (rid) => HANDLES[Number(rid)] || 'yourrestaurant';
// The parts of its menu in its own words (the same as /site.js labels): the notifications to its managers
const LABELS = {
  2: { starters: 'Aperitivos', entree: 'Platos Fuertes', salads: 'Ensaladas', sides: 'Algo Más', desserts: 'Postres', drinks: 'Bebidas',
       cocktails: 'Cócteles', frozen: 'Frozen Cócteles', beers: 'Bottles & Cans', drafts: 'Draft Beer', 'drinks-other': 'Sin Alcohol', party: 'Party Drinks',   // r78
       sandwiches: 'Hamburguesas y Sandwiches', tacos: 'Tacos y Más', classics: 'Los Clásicos', brunch: 'Brunch', 'brunch-drinks': '90 min Bottomless' },   // r78   // r76: "Spirits" again (r75 had Licores)
};
export const partWord = (rid, key, dflt) => (LABELS[Number(rid)] && LABELS[Number(rid)][key]) || dflt;
