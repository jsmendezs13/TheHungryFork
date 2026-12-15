// api/_lib/staff.js
//
// The restaurant's side of the reservations: the Reservations tab in
// manager.html. Every action here is reached through api/reservations.js with
// an action name that starts with "staff_", so the site still deploys as twelve
// functions (files starting with _ are not functions).
//
// Who may do what — decided here, on every request, from the database:
//   crew     (1) sees everything a manager sees, phones included, and changes
//                nothing — except Arrived for a guest whose QR they have just
//                scanned (staff_scan, then staff_mark with the scanned token)
//   manager  (2) marks arrived / no-show, cancels, answers big-party requests,
//                and changes the hours, holidays, rooms and rules
//   owner (3) and platform admin (4) can do all of that too
//
// The guest's email address (r42, Sebastian, 22 Oct: "Me + owners and
// managers"): owners, managers and the platform admin see it on the cards and
// the big-party requests; crew NEVER. It is still never in BOOKING_COLUMNS or
// REQUEST_COLUMNS: it is read on its own, by id, only when the caller is a
// manager or more (guestEmails), and the privacy page says who sees it.
//
// Guest messages (migration 19) live in api/_lib/messages.js. Two things about
// them are here, because they belong to the day and to Arrived: the chat sign
// on a guest's card (staff_day), and the conversation closing by itself when
// the guest arrives (staff_mark).

import { makeLimiter, allow, keyFor } from './auth.js';
import { sb, tasterIdFromRequest, loadAccess, accessProblem, levelAt, LEVEL } from './roles.js';
import crypto from 'node:crypto';
import { loadBooking, todayIn, clockIn, cleanDate, cleanText } from './booking.js';
import { cleanArrivalToken } from './qr.js';
import { waitingOnly, addHandles } from './guests.js';
import { staffLoyalty, cleanLoyalty, visitFromTable, undoVisitFromTable } from './loyalty.js';
// r43 (Sebastian, 26 Oct 22:56): every change to the settings is a notification to the owners and managers.
import { tellChange, describeRules, describeLoyalty, describeHours, dayWords, clock12 } from './changes.js';
import { saveSocial, socialOf } from './social.js';                                   // r52: Settings → Social media
import { saveGoogleRating, googleRatingOf, googleStale } from './google.js';          // r69: Settings → Google's Rating
// r70 (Sebastian, 25 Nov: "I want to build a scheduling system for the team"): Team → Schedule (api/_lib/schedule.js).
import { schedWeek, schedSave, schedCopy, schedPublish, schedMine, schedRequests, schedDecide, timeOffAsk, timeOffCancel,
         availabilitySave, shiftOffer, shiftTake, shiftRequestCancel } from './schedule.js';
// r71 (Sebastian, 25 Nov: "Clock in with a QR code that manager or owner reads"): clocking in and out (api/_lib/clock.js).
import { clockCode, clockScan, clockUndo, clockOut, clockBoard, clockFix, clockHistory, clockHours, clockXlsx } from './clock.js';
// r90 (Sebastian, 9 Dec: "add inventary system here … Start to count every ingredient"): Menu → Inventory (api/_lib/inventory.js).
import { invGet, invSummary, invItemSave, invItemRemove, invLinksSave, invStockSave, invCountSave } from './inventory.js';

// Staff are signed in, and a dashboard left open all evening asks often. These
// only stop a runaway script; they fail OPEN, because a Redis hiccup in the
// middle of service must not stop a manager marking who has arrived.
const staffReadLimiter  = makeLimiter({ requests: 600, window: '10 m', prefix: 'resv:staff:read' });
const staffWriteLimiter = makeLimiter({ requests: 200, window: '10 m', prefix: 'resv:staff:write' });

const HOUR = 3600 * 1000;

// A restaurant's day does not end at midnight. A table at 12:30 AM on Saturday
// is part of Friday night's service, so Friday's list shows it (after the
// 11:30 PM tables) and, until 5 AM, "today" is still Friday. The database
// counts the days the same way (hf_day_counts, migration 17).
export const DAY_STARTS = '05:00';
const DAY_STARTS_MIN = 5 * 60;

// The service day it is now, where the restaurant is.
export function serviceToday(timezone, now = Date.now()) {
  const p = {};
  new Intl.DateTimeFormat('en-US', { timeZone: timezone, hourCycle: 'h23', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(now)).forEach((x) => { p[x.type] = x.value; });
  const date = `${p.year}-${p.month}-${p.day}`;
  return Number(p.hour) * 60 + Number(p.minute) < DAY_STARTS_MIN ? addDays(date, -1) : date;
}
// How far from the table's time each button makes sense. Outside these, a tap
// is almost certainly on the wrong card or the wrong day.
export const RULES = {
  arriveBeforeMs: 4 * HOUR,     // a guest may turn up early; not the day before
  correctAfterMs: 36 * HOUR,    // yesterday's list can still be put right
  cancelAfterMs:  12 * HOUR,    // a guest who calls at 7:10 to say they are not coming
};

// The one place that decides which buttons a booking has. The page draws what
// this says; staff_mark asks it again before it writes.
export function movesFor(row, now = Date.now()) {
  const at = new Date(row.reserved_at).getTime();
  const since = now - at;
  const recent = since <= RULES.correctAfterMs;
  return {
    canArrive: (row.status === 'booked' || row.status === 'no_show') && at - now <= RULES.arriveBeforeMs && recent,
    canNoShow: row.status === 'booked' && since >= 0 && recent,
    canUndo:   (row.status === 'seated' || row.status === 'no_show') && recent,
    canCancel: row.status === 'booked' && since <= RULES.cancelAfterMs,
  };
}

const NO_MOVES = { canArrive: false, canNoShow: false, canUndo: false, canCancel: false };

// What each move writes, and which statuses it may start from. The "from" list
// goes into the PATCH filter, so two phones tapping at once cannot fight: the
// second write finds nothing to change.
const MOVES = {
  seated:    { from: ['booked', 'no_show'], allowed: 'canArrive' },
  no_show:   { from: ['booked'],            allowed: 'canNoShow' },
  booked:    { from: ['seated', 'no_show'], allowed: 'canUndo' },
  cancelled: { from: ['booked'],            allowed: 'canCancel' },
};

const WHY_NOT = {
  seated:    'This table is not due yet, or it was already closed. Check the day and the time.',
  no_show:   'A table can only be marked as a no-show once its time has come.',
  booked:    'This table can no longer be put back.',
  cancelled: 'This table can no longer be cancelled here.',
};

// Everything a staff read selects from reservations. guest_email is NOT here,
// on purpose, and a test fails if it ever is (r42: managers get it from guestEmails). taster_id is: it only finds the
// guest's handle (guests.js), and never goes back to the page.
const BOOKING_COLUMNS = 'id,code,area_id,taster_id,guest_name,guest_phone,party_size,reserved_at,local_date,local_time,'
                      + 'status,notes,source,seated_at,no_show_at,cancelled_at,created_at';
const REQUEST_COLUMNS = 'id,taster_id,guest_name,guest_phone,party_size,wanted_date,wanted_time,occasion,message,status,created_at';

export async function staff(req, res, body, action, helpers = {}) {
  const tasterId = tasterIdFromRequest(req);
  if (!tasterId) return res.status(401).json({ error: 'Please log in again.' });

  const writes = !['staff_days', 'staff_day', 'staff_settings', 'staff_scan', 'staff_sched_week', 'staff_sched_mine', 'staff_sched_requests',
                   'staff_clock_code', 'staff_clock_board', 'staff_clock_history', 'staff_clock_hours', 'staff_clock_xlsx',
                   'staff_inv_get', 'staff_inv_summary'].includes(action);
  if (!(await allow(writes ? staffWriteLimiter : staffReadLimiter, keyFor(tasterId), { failOpen: true }))) {
    return res.status(429).json({ error: 'Too many taps in a few minutes. Wait a moment and try again.' });
  }

  switch (action) {
    case 'staff_days':       return days(req, res, body, tasterId);
    case 'staff_day':        return day(req, res, body, tasterId, helpers);
    case 'staff_scan':       return scan(req, res, body, tasterId);
    case 'staff_mark':       return mark(req, res, body, tasterId);
    case 'staff_answer':     return answer(req, res, body, tasterId, helpers);
    case 'staff_settings':   return settingsRead(req, res, body, tasterId);
    case 'staff_save_rules': return saveRules(req, res, body, tasterId);
    case 'staff_save_hours': return saveHours(req, res, body, tasterId);
    case 'staff_closure':    return closure(req, res, body, tasterId);
    case 'staff_area':       return area(req, res, body, tasterId);
    case 'staff_loyalty_save': return saveLoyalty(req, res, body, tasterId);
    case 'staff_grade_save': return saveGrade(req, res, body, tasterId);       // r34
    case 'staff_request_mail_save': return saveRequestMail(req, res, body, tasterId);   // r42
    case 'staff_social_save': return saveSocial(req, res, body, tasterId, { gate, tellChange, timezoneOf: socialZone });   // r52
    case 'staff_google_save': return saveGoogleRating(req, res, body, tasterId, { gate, tellChange, timezoneOf: socialZone });   // r69
    // r70: the team's schedule
    case 'staff_sched_week':     return schedWeek(req, res, body, tasterId, { gate });
    case 'staff_sched_save':     return schedSave(req, res, body, tasterId, { gate });
    case 'staff_sched_copy':     return schedCopy(req, res, body, tasterId, { gate });
    case 'staff_sched_publish':  return schedPublish(req, res, body, tasterId, { gate });
    case 'staff_sched_mine':     return schedMine(req, res, body, tasterId, { gate });
    case 'staff_sched_requests': return schedRequests(req, res, body, tasterId, { gate });
    case 'staff_sched_decide':   return schedDecide(req, res, body, tasterId, { gate });
    case 'staff_timeoff_ask':    return timeOffAsk(req, res, body, tasterId, { gate });
    case 'staff_timeoff_cancel': return timeOffCancel(req, res, body, tasterId, { gate });
    case 'staff_availability_save': return availabilitySave(req, res, body, tasterId, { gate });
    case 'staff_shift_offer':    return shiftOffer(req, res, body, tasterId, { gate });
    case 'staff_shift_take':     return shiftTake(req, res, body, tasterId, { gate });
    case 'staff_shift_request_cancel': return shiftRequestCancel(req, res, body, tasterId, { gate });
    // r71: clocking in and out
    case 'staff_clock_code':     return clockCode(req, res, body, tasterId, { gate });
    case 'staff_clock_scan':     return clockScan(req, res, body, tasterId, { gate });
    case 'staff_clock_undo':     return clockUndo(req, res, body, tasterId, { gate });
    case 'staff_clock_out':      return clockOut(req, res, body, tasterId, { gate });
    case 'staff_clock_board':    return clockBoard(req, res, body, tasterId, { gate });
    case 'staff_clock_fix':      return clockFix(req, res, body, tasterId, { gate });
    case 'staff_clock_history':  return clockHistory(req, res, body, tasterId, { gate });
    case 'staff_clock_hours':    return clockHours(req, res, body, tasterId, { gate });
    case 'staff_clock_xlsx':     return clockXlsx(req, res, body, tasterId, { gate });
    // r90: the inventory
    case 'staff_inv_get':         return invGet(req, res, body, tasterId, { gate });
    case 'staff_inv_summary':     return invSummary(req, res, body, tasterId, { gate });
    case 'staff_inv_item_save':   return invItemSave(req, res, body, tasterId, { gate });
    case 'staff_inv_item_remove': return invItemRemove(req, res, body, tasterId, { gate });
    case 'staff_inv_links_save':  return invLinksSave(req, res, body, tasterId, { gate });
    case 'staff_inv_stock_save':  return invStockSave(req, res, body, tasterId, { gate });
    case 'staff_inv_count_save':  return invCountSave(req, res, body, tasterId, { gate });
    default:                 return res.status(400).json({ error: 'Unknown action.' });
  }
}

// ── WHO IS ASKING ─────────────────────────────────────────────────────────────
// Answers the request itself and returns null when the caller may not go on.
export async function gate(res, tasterId, restaurantId, need, req) {   // r46: the table map (floor.js) asks the same way
  const rid = Number(restaurantId);
  if (!Number.isInteger(rid) || rid < 1) { res.status(400).json({ error: 'Which restaurant?' }); return null; }
  const access = await loadAccess(tasterId, req);           // r43: req, so the session's device is checked
  const problem = accessProblem(access);
  if (problem) { res.status(problem.status).json({ error: problem.error, ...(problem.reason ? { reason: problem.reason } : {}) }); return null; }
  const level = levelAt(access, rid);
  if (level < need) {
    res.status(403).json({
      error: level >= LEVEL.crew
        ? 'Only a manager can change this. Crew can look at everything but not change it.'
        : 'This account has no access to this restaurant\'s reservations.',
    });
    return null;
  }
  return { rid, level, canEdit: level >= LEVEL.manager, firstName: access.firstName || null };
}

// Who answers guest messages at a restaurant (Sebastian, 8 Oct): owners,
// managers and the platform admin always; crew only when a manager has switched
// "Answers guest messages" on for them in Team (restaurant_roles.can_message).
// Before migration 19 the column is not there, and crew answer nothing.
export async function canMessageAt(tasterId, restaurantId, level) {
  if (level >= LEVEL.manager) return true;
  if (level < LEVEL.crew) return false;
  const got = await sb(`/restaurant_roles?taster_id=eq.${Number(tasterId)}&restaurant_id=eq.${Number(restaurantId)}` +
                       '&role=eq.crew&select=can_message');
  return got.ok && Array.isArray(got.data) && got.data.some((r) => r.can_message === true);
}

async function settingsFor(res, rid) {
  const loaded = await loadBooking(rid);
  if (!loaded || loaded.error) {
    res.status(loaded && loaded.error ? 502 : 404).json({
      error: loaded && loaded.error
        ? 'Could not read the booking settings (the database answered ' + loaded.status + ').'
        : 'Restaurant not found.',
    });
    return null;
  }
  return { loaded, settings: loaded.settings || {}, timezone: (loaded.settings && loaded.settings.timezone) || 'America/New_York' };
}

// ── THE DAY CAROUSEL ──────────────────────────────────────────────────────────
async function days(req, res, body, tasterId) {
  const who = await gate(res, tasterId, body.restaurantId, LEVEL.crew, req);
  if (!who) return;
  const s = await settingsFor(res, who.rid);
  if (!s) return;
  const today = serviceToday(s.timezone);
  let from = cleanDate(body.from) || addDays(today, -30);
  let to = cleanDate(body.to) || addDays(today, 90);
  if (to < from) [from, to] = [to, from];
  if (daysBetween(from, to) > 200) to = addDays(from, 200);   // one screen never needs more

  const rows = await sb('/rpc/hf_day_counts', {
    method: 'POST', body: JSON.stringify({ p_restaurant: who.rid, p_from: from, p_to: to }),
  });
  if (!rows.ok || !Array.isArray(rows.data)) {
    return res.status(502).json({
      error: 'Could not count the bookings (the database answered ' + rows.status + '). '
           + (rows.status === 404 ? 'That usually means migration 17 has not been run yet.' : ''),
    });
  }
  return res.status(200).json({
    success: true, today, timezone: s.timezone, from, to,
    days: rows.data.map(dressDay),
  });
}

function dressDay(r) {
  return { date: r.day, tables: r.tables, people: r.people, arrived: r.arrived,
           noShows: r.no_shows, cancelled: r.cancelled, open: !!r.is_open };
}

// ── ONE DAY: THE BOOKINGS, THE ROOMS, THE REQUESTS ────────────────────────────
async function day(req, res, body, tasterId, helpers = {}) {
  const who = await gate(res, tasterId, body.restaurantId, LEVEL.crew, req);
  if (!who) return;
  const s = await settingsFor(res, who.rid);
  if (!s) return;
  const today = serviceToday(s.timezone);
  const date = cleanDate(body.date) || today;
  const next = addDays(date, 1);

  // The day and the small hours after it; the tables before 5 AM on the day
  // itself belong to the night before.
  const [bookings, areas, requests] = await Promise.all([
    sb(`/reservations?restaurant_id=eq.${who.rid}&local_date=in.(${date},${next})&select=${BOOKING_COLUMNS}` +
       '&order=local_date.asc,local_time.asc,id.asc&limit=1000'),
    sb(`/restaurant_areas?restaurant_id=eq.${who.rid}&select=id,name,seats,tables,is_active,sort_order&order=sort_order.asc,id.asc`),
    sb(`/reservation_requests?restaurant_id=eq.${who.rid}&status=eq.new&wanted_date=gte.${today}` +
       `&select=${REQUEST_COLUMNS}&order=wanted_date.asc,created_at.asc&limit=50`),
  ]);
  if (!bookings.ok || !Array.isArray(bookings.data)) {
    return res.status(502).json({ error: 'Could not read the bookings (the database answered ' + bookings.status + ').' });
  }
  const areaList = Array.isArray(areas.data) ? areas.data : [];
  const areaName = {};
  areaList.forEach((a) => { areaName[a.id] = a.name; });
  const now = Date.now();

  const requestRows = requests.ok && Array.isArray(requests.data) ? requests.data : [];
  // r29 (Sebastian, 12 Oct: "add the information of the email of the client"): the card says whether the
  // request came with an email, never which one — staff do not see guests' addresses. The address is not
  // selected here: the question is asked of the database ("which of these are not null") and only ids come back.
  let withEmail = new Set();
  if (requestRows.length) {
    const ids = requestRows.map((q) => Number(q.id)).filter(Number.isInteger);
    const got = ids.length ? await sb(`/reservation_requests?id=in.(${ids.join(',')})&guest_email=not.is.null&select=id`) : null;
    if (got && got.ok && Array.isArray(got.data)) withEmail = new Set(got.data.map((x) => Number(x.id)));
  }
  await addHandles([...bookings.data, ...requestRows]);
  const dayRows = bookings.data.filter((r) => inServiceDay(r, date));
  const dressed = dayRows.map((r) => dressBooking(r, s.timezone, areaName, now, who.canEdit, date));
  // r42: the guest's email on each card and request, for managers and up only.
  let emails = null, requestEmails = null;
  if (who.level >= LEVEL.manager) {
    [emails, requestEmails] = await Promise.all([
      guestEmails('reservations', dayRows.map((r) => r.id)),
      guestEmails('reservation_requests', requestRows.map((q) => q.id)),
    ]);
    dressed.forEach((b) => { b.email = emails[b.id] || null; });
  }
  const live = dressed.filter((b) => b.status !== 'cancelled');
  // r48 (Sebastian, 30 Oct 16:54: "a sign that shows the capacity in real time"): today only, the seats in use now.
  const inUse = date === today ? await seatsInUse(who.rid, areaList, dressed) : null;

  // The chat sign on a card whose guest has written, and the count on the
  // messages bubble — only for those who answer guests.
  const canMessage = await canMessageAt(tasterId, who.rid, who.level);
  let messages = null;
  if (canMessage) {
    const ids = dressed.map((b) => Number(b.id));
    const [threads, unread] = await Promise.all([
      ids.length ? sb(`/reservation_threads?reservation_id=in.(${ids.join(',')})&select=reservation_id,closed_at`) : { ok: true, data: [] },
      sb(`/reservation_messages?restaurant_id=eq.${who.rid}&from_guest=is.true&read_at=is.null&select=id,reservation_id&limit=2000`),
    ]);
    if (threads.ok && unread.ok && Array.isArray(threads.data) && Array.isArray(unread.data)) {
      // New = a guest still waiting for an answer (guests.js).
      const waiting = await waitingOnly(unread.data);
      const count = {};
      waiting.forEach((m) => { count[m.reservation_id] = (count[m.reservation_id] || 0) + 1; });
      const open = {};
      threads.data.forEach((t) => { open[t.reservation_id] = !t.closed_at; });
      dressed.forEach((b) => {
        b.chat = b.id in open ? { open: open[b.id], unread: count[b.id] || 0 } : null;
        // r42: no conversation yet, and the table still kept: the restaurant may start one.
        b.canWrite = !b.chat && Date.parse(b.at) + KEEP_MS > now;
      });
      messages = { unread: waiting.length, conversations: Object.keys(count).length };
    }
  }
  // r30 (Sebastian, 13 Oct): the chat button on each big-party request — how
  // many messages it has and how many from the guest nobody has read. Only for
  // those who answer guests; null per request before migration 20.
  let requestChats = {};
  if (canMessage && requestRows.length && typeof helpers.requestSummaries === 'function') {
    requestChats = await helpers.requestSummaries(requestRows.map((q) => q.id));
  }
  // r69: Google's Rating not checked for 30 days or more: a reminder at the top of the day (managers and owners)
  const googleCheck = who.canEdit ? await googleStale(who.rid).catch(() => null) : null;
  return res.status(200).json({
    success: true,
    today, date, timezone: s.timezone, now: new Date(now).toISOString(),
    level: who.level, canEdit: who.canEdit, googleCheck,
    // null: this account does not answer guests here, or migration 19 is not run.
    messages,
    settings: {
      enabled: !!s.settings.is_enabled,
      graceMinutes: s.settings.grace_minutes,
      autoReleaseLate: !!s.settings.auto_release_late,
      holdMinutes: s.settings.hold_minutes,
      slotMinutes: s.settings.slot_minutes,
    },
    counts: {
      tables:    live.length,
      people:    live.reduce((n, b) => n + b.party, 0),
      arrived:   dressed.filter((b) => b.status === 'seated' || b.status === 'done').length,
      noShows:   dressed.filter((b) => b.status === 'no_show').length,
      cancelled: dressed.length - live.length,
    },
    bookings: dressed,
    inUse,
    areas: areaList.filter((a) => a.is_active).map((a) => ({ id: a.id, name: a.name, seats: a.seats })),
    requests: requestRows.map((q) => {
      const out = dressRequest(q, withEmail.has(Number(q.id)), canMessage ? (requestChats[q.id] || null) : null);
      if (requestEmails) out.email = requestEmails[q.id] || null;     // r42: managers and up only
      return out;
    }),
  });
}

// r42: conversations are kept 90 days after the table (api/_lib/messages.js).
const KEEP_MS = 90 * 24 * 3600 * 1000;

// r42: { id: email } for some bookings or requests. Only ever called for a
// manager or more. One small read by id, apart from every other read.
async function guestEmails(table, ids) {
  const list = [...new Set(ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  const out = {};
  if (!list.length) return out;
  const got = await sb(`/${table}?id=in.(${list.join(',')})&guest_email=not.is.null&select=id,guest_email&limit=${list.length}`);
  (got.ok && Array.isArray(got.data) ? got.data : []).forEach((x) => { if (x.guest_email) out[x.id] = String(x.guest_email); });
  return out;
}

export function inServiceDay(r, date) {
  const t = String(r.local_time || '00:00').slice(0, 5);
  return (r.local_date === date && t >= DAY_STARTS) || (r.local_date === addDays(date, 1) && t < DAY_STARTS);
}

// serviceDate: the day whose list this card is on. A table in the small hours
// after it counts its minutes past midnight (12:30 AM = 24:30), so the clock on
// the page keeps rolling forward instead of jumping back to the morning.
// r48: the seats in use right now, of the open rooms' seats — every busy table on the map counts its seats (a walk-in
// too); a party marked Arrived that sits at no table on the map (a room not drawn, or the map not opened since)
// counts its people. Before migration 32 (no map): the Arrived parties only.
export async function seatsInUse(rid, areaList, dressed) {
  const open = areaList.filter((a) => a.is_active);
  const of = open.reduce((n, a) => n + (Number(a.seats) || 0), 0);
  const openIds = new Set(open.map((a) => Number(a.id)));
  const [tables, sessions] = await Promise.all([
    sb(`/floor_tables?restaurant_id=eq.${rid}&select=number,seats`),
    sb(`/table_sessions?restaurant_id=eq.${rid}&ended_at=is.null&select=area_id,tables,reservation_id`),
  ]);
  const map = tables.ok && sessions.ok && Array.isArray(tables.data) && Array.isArray(sessions.data);
  const seatsOf = {};
  if (map) tables.data.forEach((t) => { seatsOf[t.number] = Number(t.seats) || 0; });
  let used = 0;
  const atTable = new Set();
  if (map) {
    sessions.data.forEach((x) => {
      if (x.reservation_id) atTable.add(Number(x.reservation_id));
      if (openIds.has(Number(x.area_id))) (x.tables || []).forEach((n) => { used += seatsOf[n] || 0; });
    });
  }
  dressed.forEach((b) => { if (b.status === 'seated' && !atTable.has(Number(b.id))) used += Number(b.party) || 0; });
  return { used: Math.min(used, of), of };
}

export function dressBooking(r, timezone, areaName, now, canEdit, serviceDate) {
  const [hh, mm] = String(r.local_time || '00:00').split(':').map(Number);
  const late = serviceDate && r.local_date !== serviceDate ? 1440 : 0;
  return {
    id:     r.id,
    code:   r.code,
    name:   r.guest_name,
    handle: r.handle || null,
    phone:  r.guest_phone,
    party:  r.party_size,
    areaId: r.area_id || null,
    areaName: r.area_id ? areaName[r.area_id] || null : null,
    date:   r.local_date,
    time:   `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`,
    minutes: late + hh * 60 + mm,
    at:     new Date(r.reserved_at).toISOString(),
    label:  clockIn(timezone, r.reserved_at).label,
    status: r.status,
    notes:  r.notes || null,
    source: r.source,
    seatedLabel: r.seated_at ? clockIn(timezone, r.seated_at).label : null,
    // Crew get the same card with no buttons at all.
    ...(canEdit ? movesFor(r, now) : NO_MOVES),
  };
}

function dressRequest(q, hasEmail, chat = null) {
  return {
    chat,                                        // r30: { count, unread } or null (cannot answer here, or no migration 20)
    id: q.id, name: q.guest_name, handle: q.handle || null, phone: q.guest_phone, party: q.party_size,
    hasEmail: hasEmail === true,                 // whether, never which (r29)
    date: q.wanted_date, time: q.wanted_time ? String(q.wanted_time).slice(0, 5) : null,
    occasion: q.occasion || null, message: q.message || null, status: q.status, createdAt: q.created_at,
  };
}

// ── A TABLE'S QR CODE, SCANNED AT THE DOOR ────────────────────────────────────
// The phone's camera opens manager.html#arrive=<token>; the page asks here.
// Anyone with a role at the table's restaurant gets the table back — crew
// included, with Arrived if it is due — and nobody else learns anything about
// it, not even whether the token exists.
export function serviceDateOf(r) {
  const t = String(r.local_time || '00:00').slice(0, 5);
  return t < DAY_STARTS ? addDays(r.local_date, -1) : r.local_date;
}

async function scan(req, res, body, tasterId) {
  const token = cleanArrivalToken(body.token);
  if (!token) return res.status(400).json({ error: 'That is not a table\'s QR code.' });
  const NOT_HERE = { error: 'This QR code is not a table at your restaurant.' };
  // Who is asking comes first, so a real token and a made-up one go the same
  // way: someone with no role anywhere never makes the table be looked up
  // (review, 1 Oct).
  const access = await loadAccess(tasterId, req);           // r43
  const problem = accessProblem(access);
  if (problem) return res.status(problem.status).json({ error: problem.error, ...(problem.reason ? { reason: problem.reason } : {}) });
  const staffSomewhere = access.isPlatformAdmin
    || Object.values(access.byRestaurant || {}).some((e) => e && e.level >= LEVEL.crew);
  if (!staffSomewhere) return res.status(404).json(NOT_HERE);
  const found = await sb(`/reservations?arrival_token=eq.${token}&select=${BOOKING_COLUMNS},restaurant_id&limit=1`);
  if (!found.ok) return res.status(502).json({ error: 'Could not read the table (the database answered ' + found.status + ').' });
  const row = Array.isArray(found.data) && found.data.length ? found.data[0] : null;
  // Not there and somebody else's are the same answer, so a guess learns nothing.
  const level = row ? levelAt(access, row.restaurant_id) : LEVEL.none;
  if (!row || level < LEVEL.crew) return res.status(404).json(NOT_HERE);

  const s = await loadBooking(row.restaurant_id);
  const timezone = (s && s.settings && s.settings.timezone) || 'America/New_York';
  const area = row.area_id ? await sb(`/restaurant_areas?id=eq.${row.area_id}&select=id,name`) : null;
  const areaName = {};
  if (area && area.ok && Array.isArray(area.data)) area.data.forEach((a) => { areaName[a.id] = a.name; });
  const date = serviceDateOf(row);
  await addHandles([row]);
  const booking = dressBooking(row, timezone, areaName, Date.now(), true, date);
  // Crew: the one button the scan gives them is Arrived.
  if (level < LEVEL.manager) Object.assign(booking, { canNoShow: false, canUndo: false, canCancel: false });
  return res.status(200).json({
    success: true, restaurantId: row.restaurant_id, date, today: serviceToday(timezone), level, booking,
  });
}

function sameToken(a, b) {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

// ── ARRIVED · NO-SHOW · UNDO · CANCEL ─────────────────────────────────────────
export async function mark(req, res, body, tasterId) {   // r46: "their party is here" on the table map is this same Arrived
  const id = Number(body.id);
  const to = String(body.to || '');
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Which table?' });
  const move = MOVES[to];
  if (!move) return res.status(400).json({ error: 'Unknown change.' });

  // The restaurant comes from the booking itself, never from the request: a
  // manager of one restaurant cannot touch another's tables by sending its id.
  let found = await sb(`/reservations?id=eq.${id}&select=${BOOKING_COLUMNS},restaurant_id,arrival_token&limit=1`);
  // Before migration 18 there is no token column: everything works as before
  // (and nobody's token matches, so crew still change nothing).
  if (!found.ok && found.status === 400) found = await sb(`/reservations?id=eq.${id}&select=${BOOKING_COLUMNS},restaurant_id&limit=1`);
  if (!found.ok || !Array.isArray(found.data) || !found.data.length) {
    return res.status(404).json({ error: 'That table is not there any more.' });
  }
  const row = found.data[0];
  // The token from the guest's QR lets the whole crew press Arrived — for this
  // table only, and only Arrived. Everything else still needs a manager.
  const scanned = to === 'seated' && cleanArrivalToken(body.token) && sameToken(row.arrival_token, cleanArrivalToken(body.token));
  delete row.arrival_token;                 // never goes back to the page
  const who = await gate(res, tasterId, row.restaurant_id, scanned ? LEVEL.crew : LEVEL.manager, req);
  if (!who) return;
  await addHandles([row]);                  // after the check: nobody else's table is looked at

  const s = await loadBooking(row.restaurant_id);
  const timezone = (s && s.settings && s.settings.timezone) || 'America/New_York';
  const now = Date.now();

  if (!movesFor(row, now)[move.allowed]) {
    return res.status(409).json({ error: WHY_NOT[to], booking: dressBooking(row, timezone, {}, now, who.canEdit) });
  }

  const stamp = new Date(now).toISOString();
  const fields = { status: to, updated_at: stamp };
  if (to === 'seated')    Object.assign(fields, { seated_at: stamp, no_show_at: null });
  if (to === 'no_show')   Object.assign(fields, { no_show_at: stamp });
  if (to === 'booked')    Object.assign(fields, { seated_at: null, no_show_at: null });
  if (to === 'cancelled') Object.assign(fields, { cancelled_at: stamp, cancelled_by: tasterId });

  const done = await sb(`/reservations?id=eq.${id}&status=in.(${move.from.join(',')})`, {
    method: 'PATCH',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify(fields),
  });
  if (!done.ok) {
    console.error('[staff:mark] update failed', id, to, done.status);
    return res.status(502).json({ error: 'Could not save that. Please try again.' });
  }
  if (!Array.isArray(done.data) || !done.data.length) {
    // Somebody else changed it first (another phone, or the guest's own link).
    const fresh = await sb(`/reservations?id=eq.${id}&select=${BOOKING_COLUMNS}&limit=1`);
    const now2 = fresh.ok && Array.isArray(fresh.data) && fresh.data.length ? fresh.data[0] : row;
    now2.handle = row.handle || null;
    return res.status(409).json({
      error: 'Someone changed this table a moment ago. The list now shows what it is.',
      booking: dressBooking(now2, timezone, {}, Date.now(), who.canEdit),
    });
  }
  console.log('[staff:mark] taster', tasterId, 'set', row.code, 'to', to);
  await arrivalClosesChat(id, to, scanned, tasterId, stamp, row.status);
  // r31 (Sebastian, 13 Oct): the table's QR scanned at the door is a visit —
  // a stamp on the guest's card and an invite to share, like a check-in. A tap
  // on Arrived without the scan is not. Undo takes the visit back.
  let visit = null;
  if (to === 'seated' && scanned) visit = await visitFromTable({ ...row, restaurant_id: row.restaurant_id }, tasterId, who.firstName);
  else if (to === 'booked' && row.status === 'seated') await undoVisitFromTable(id);
  done.data[0].handle = row.handle || null;
  // Crew get the card back without buttons, as on their list.
  return res.status(200).json({ success: true, booking: dressBooking(done.data[0], timezone, {}, Date.now(), who.canEdit),
                                ...(visit ? { visit } : {}) });
}

// The guest is here: their conversation closes by itself (Sebastian, 8 Oct),
// saying how they came in (the QR, or a tap on Arrived). Undo puts it back the
// way it was. A conversation the staff closed by hand is left alone, and a
// table nobody wrote about has nothing to close. Never stops the mark itself.
async function arrivalClosesChat(id, to, scanned, tasterId, stamp, from) {
  try {
    if (to === 'seated') {
      await sb(`/reservation_threads?reservation_id=eq.${Number(id)}&closed_at=is.null`, {
        method: 'PATCH', headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ closed_at: stamp, closed_reason: scanned ? 'qr' : 'arrived', closed_by: tasterId }),
      });
    } else if (to === 'booked' && from === 'seated') {
      // The arrival was a mistake: it never happened, so neither did the
      // close, and the guest's 24 hours do not start from it (the database
      // forgets the first close only when it was this one).
      await sb(`/reservation_threads?reservation_id=eq.${Number(id)}&closed_reason=in.(arrived,qr)`, {
        method: 'PATCH', headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ closed_at: null, closed_reason: null, closed_by: null, first_closed_at: null,
                               reopened_at: stamp, reopened_by: 'staff' }),
      });
    }
  } catch (err) {
    console.error('[staff:mark] conversation not closed', id, err && err.message);
  }
}

// ── YES OR NO TO A BIG PARTY ──────────────────────────────────────────────────
const ACCEPT_REFUSED = {
  gone:     'That request is not there any more.',
  answered: 'Someone has already answered this request.',
  past:     'That time has already passed. Pick a later one.',
  area:     'That room is not open for bookings. Pick another room.',
  too_big:  'More than 50 people cannot be held as one booking yet. Call the guest and block the room by hand.',
};

async function answer(req, res, body, tasterId, helpers) {
  const requestId = Number(body.requestId);
  if (!Number.isInteger(requestId) || requestId < 1) return res.status(400).json({ error: 'Which request?' });
  const decision = String(body.decision || '');
  if (decision !== 'accept' && decision !== 'decline') return res.status(400).json({ error: 'Accept or decline?' });

  // guest_email is read here only to send the confirmation. It never goes back
  // to the page.
  const found = await sb(`/reservation_requests?id=eq.${requestId}` +
                         '&select=id,restaurant_id,status,guest_name,guest_email,party_size&limit=1');
  if (!found.ok || !Array.isArray(found.data) || !found.data.length) {
    return res.status(404).json({ error: ACCEPT_REFUSED.gone });
  }
  const q = found.data[0];
  const who = await gate(res, tasterId, q.restaurant_id, LEVEL.manager, req);
  if (!who) return;
  if (q.status !== 'new') return res.status(409).json({ error: ACCEPT_REFUSED.answered });

  if (decision === 'decline') {
    const done = await sb(`/reservation_requests?id=eq.${requestId}&status=eq.new`, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({ status: 'declined', reply_note: cleanText(body.note, 1000),
                             decided_by: tasterId, decided_at: new Date().toISOString() }),
    });
    if (!done.ok) return res.status(502).json({ error: 'Could not save that. Please try again.' });
    if (!Array.isArray(done.data) || !done.data.length) return res.status(409).json({ error: ACCEPT_REFUSED.answered });
    return res.status(200).json({ success: true, declined: true });
  }

  const s = await settingsFor(res, q.restaurant_id);
  if (!s) return;
  const date = cleanDate(body.date);
  const time = /^([01]\d|2[0-3]):[0-5]\d$/.test(String(body.time || '')) ? String(body.time) : null;
  if (!date || !time) return res.status(400).json({ error: 'Pick the day and the time for the table.' });
  const at = zonedToUtc(date, time, s.timezone);
  if (!at) return res.status(400).json({ error: 'That time does not exist on that day (the clocks change). Pick another.' });
  const areaId = Number(body.areaId);
  if (!Number.isInteger(areaId) || areaId < 1) return res.status(400).json({ error: 'Pick the room.' });

  const made = await sb('/rpc/hf_accept_request', {
    method: 'POST',
    body: JSON.stringify({ p_request: requestId, p_at: at.toISOString(), p_area: areaId, p_by: tasterId }),
  });
  if (!made.ok || !Array.isArray(made.data) || !made.data.length) {
    console.error('[staff:answer] hf_accept_request failed', made.status);
    return res.status(502).json({
      error: 'Could not make the table (the database answered ' + made.status + '). '
           + (made.status === 404 ? 'That usually means migration 17 has not been run yet.' : ''),
    });
  }
  const result = made.data[0];
  if (!result.ok) {
    return res.status(409).json({ error: ACCEPT_REFUSED[result.reason] || ACCEPT_REFUSED.answered, reason: result.reason });
  }

  // The guest hears about it the same way an online booking does, with the
  // same caps. If this fails the table still stands; the page says "call them".
  let emailSent = false;
  if (q.guest_email && typeof helpers.confirmByEmail === 'function') {
    try {
      const areaRow = await sb(`/restaurant_areas?id=eq.${areaId}&select=name`);
      emailSent = await helpers.confirmByEmail({
        reservationId: result.reservation_id, email: q.guest_email, loaded: s.loaded, timezone: s.timezone,
        at: at.toISOString(), party: q.party_size, code: result.code, guestName: q.guest_name,
        areaName: areaRow.ok && Array.isArray(areaRow.data) && areaRow.data.length ? areaRow.data[0].name : null,
      });
    } catch (err) {
      console.error('[staff:answer] confirmation threw', result.reservation_id, err && err.message);
    }
  }
  // r30: what was said about the request goes on with the table. Never fails the booking.
  if (typeof helpers.moveToTable === 'function') {
    try {
      await helpers.moveToTable(requestId, { id: result.reservation_id, restaurant_id: q.restaurant_id, at: at.toISOString(),
                                             serviceDate: time < DAY_STARTS ? addDays(date, -1) : date });
    } catch (err) {
      console.error('[staff:answer] moving the conversation threw', requestId, err && err.message);
    }
  }
  console.log('[staff:answer] taster', tasterId, 'accepted request', requestId, 'as', result.code);
  return res.status(200).json({
    success: true, accepted: true, code: result.code, date, emailSent,
    guestName: q.guest_name, ...clockIn(s.timezone, at),
  });
}

// A day and a clock time where the restaurant is, as a real moment. null when
// that time does not exist there (the hour the clocks jump forward).
export function zonedToUtc(date, time, timezone) {
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm] = time.split(':').map(Number);
  const wanted = Date.UTC(y, m - 1, d, hh, mm);
  let guess = wanted;
  for (let i = 0; i < 3; i++) guess = wanted - offsetAt(guess, timezone);
  const back = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(new Date(guess)).replace(',', '');
  return back === `${date} ${time}` ? new Date(guess) : null;
}

function offsetAt(ms, timezone) {
  const p = {};
  new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(ms)).forEach((x) => { p[x.type] = x.value; });
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(ms / 1000) * 1000;
}

// ── SETTINGS: EVERYTHING THE MANAGER OWNS, AND THE NUMBERS ────────────────────
// ── LUCKY BITE · STAMPS · INVITES (r31) ───────────────────────────────────────
// The restaurant's own rules for its own rewards. Managers and owners choose;
// crew see them. The count of dishes so far is never touched from here.
async function saveLoyalty(req, res, body, tasterId) {
  const who = await gate(res, tasterId, body.restaurantId, LEVEL.manager, req);
  if (!who) return;
  const clean = cleanLoyalty(body.loyalty);
  if (clean.error) return res.status(400).json({ error: clean.error });
  const was = await sb(`/loyalty_settings?restaurant_id=eq.${who.rid}&select=*&limit=1`);       // r43: as it was
  const prev = was.ok && Array.isArray(was.data) ? was.data[0] || null : null;
  const saved = await sb('/loyalty_settings?on_conflict=restaurant_id', {
    method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
    body: JSON.stringify({ restaurant_id: who.rid, ...clean.row, updated_at: new Date().toISOString(), updated_by: tasterId }),
  });
  if (!saved.ok) {
    return res.status(saved.status === 404 ? 409 : 502).json({
      error: saved.status === 404 ? 'Rewards are not set up yet: migration 21 has not been run.' : 'Could not save that. Please try again.',
    });
  }
  console.log('[staff:loyalty] taster', tasterId, 'saved rewards for', who.rid, JSON.stringify(clean.row));
  const what = describeLoyalty(prev, clean.row);
  if (what) await tellChange(who.rid, tasterId, what, { go: 'settings' });
  return res.status(200).json({ success: true, loyalty: await staffLoyalty(who.rid) });
}

// ── THE SANITARY INSPECTION GRADE (r34) ───────────────────────────────────────
// Sebastian, 15 Oct: the restaurant sets its letter itself, A, B or C, or none
// (then the menu shows no grade). Seb's Analytics does not check it; the Terms
// say so, and that the card at the restaurant's door is the official one.
// Managers and owners choose; crew see it. Before migration 24 there is no
// column: { ready: false }, and Settings says so.
export const GRADES = ['A', 'B', 'C'];
export async function gradeOf(rid, timezone = 'America/New_York') {
  const got = await sb(`/restaurants?id=eq.${Number(rid)}&select=sanitary_grade,sanitary_grade_at,sanitary_grade_by`);
  if (!got.ok || !Array.isArray(got.data) || !got.data[0]) return { ready: false };
  const r = got.data[0];
  let by = null;
  if (r.sanitary_grade_by) {
    const t = await sb(`/tasters?id=eq.${Number(r.sanitary_grade_by)}&select=first_name`);
    by = t.ok && Array.isArray(t.data) && t.data[0] ? (String(t.data[0].first_name || '').trim().split(/\s+/)[0] || null) : null;
  }
  const on = r.sanitary_grade_at
    ? new Intl.DateTimeFormat('en-US', { timeZone: timezone, month: 'short', day: 'numeric', year: 'numeric' }).format(new Date(r.sanitary_grade_at))
    : null;
  return { ready: true, grade: GRADES.includes(r.sanitary_grade) ? r.sanitary_grade : null, changedOn: on, changedBy: by };
}

// r52: the restaurant's time zone, for "Last changed Nov 9" under the social links.
async function socialZone(rid) {
  const s = await loadBooking(rid).catch(() => null);
  return (s && s.settings && s.settings.timezone) || 'America/New_York';
}

async function saveGrade(req, res, body, tasterId) {
  const who = await gate(res, tasterId, body.restaurantId, LEVEL.manager, req);
  if (!who) return;
  const grade = body.grade === null || body.grade === '' || body.grade === 'none' ? null : body.grade;
  if (grade !== null && !(typeof grade === 'string' && GRADES.includes(grade))) return res.status(400).json({ error: 'The grade is A, B, C, or none.' });
  const was = await sb(`/restaurants?id=eq.${who.rid}&select=sanitary_grade`);                 // r43: as it was
  const prevGrade = was.ok && Array.isArray(was.data) && was.data[0] ? was.data[0].sanitary_grade || null : null;
  const saved = await sb(`/restaurants?id=eq.${who.rid}`, {
    method: 'PATCH', headers: { Prefer: 'return=representation' },
    body: JSON.stringify({ sanitary_grade: grade, sanitary_grade_at: new Date().toISOString(), sanitary_grade_by: tasterId }),
  });
  if (!saved.ok || !Array.isArray(saved.data) || !saved.data.length) {
    // r35: say why, with the database's answer in it. A 401 or 403 is the server
    // missing its permission on restaurants (the r34 grants fix gives it).
    const st = saved.status, code = saved.data && saved.data.code;
    console.error('[staff:grade] save failed', who.rid, st, code || '');
    if (st === 400 && code === '23514') return res.status(400).json({ error: 'The grade is A, B, C, or none.' });
    if (st === 400 && (!code || code === 'PGRST204' || code === '42703')) return res.status(409).json({ error: 'The grade is not set up yet: migration 24 has not been run.' });
    if (st === 401 || st === 403) {
      return res.status(502).json({ error: 'Could not save the grade (the database answered ' + st + '): the server is missing its permission to change the restaurant. Seb\u2019s Analytics has to run the grants fix.' });
    }
    return res.status(502).json({ error: 'Could not save the grade (the database answered ' + st + '). Please try again.' });
  }
  console.log('[staff:grade] taster', tasterId, 'set the grade of', who.rid, 'to', grade || 'none');
  if (prevGrade !== grade) {
    await tellChange(who.rid, tasterId, grade ? `set the sanitary grade on the menu: ${prevGrade || 'none'} → ${grade}` : `took the sanitary grade off the menu (it was ${prevGrade})`, { go: 'settings' });
  }
  const s = await loadBooking(who.rid).catch(() => null);
  const tz = (s && s.settings && s.settings.timezone) || 'America/New_York';
  return res.status(200).json({ success: true, grade: await gradeOf(who.rid, tz) });
}

async function settingsRead(req, res, body, tasterId) {
  const who = await gate(res, tasterId, body.restaurantId, LEVEL.crew, req);
  if (!who) return;
  const s = await settingsFor(res, who.rid);
  if (!s) return;
  const today = todayIn(s.timezone);
  const monthStart = today.slice(0, 8) + '01';
  const lastMonthStart = addMonths(monthStart, -1);

  const [hours, closures, areas, counts] = await Promise.all([
    sb(`/restaurant_hours?restaurant_id=eq.${who.rid}&select=weekday,opens_at,closes_at&order=weekday.asc,opens_at.asc`),
    sb(`/restaurant_closures?restaurant_id=eq.${who.rid}&closure_date=gte.${today}` +
       '&select=closure_date,opens_at,closes_at,reason&order=closure_date.asc&limit=100'),
    sb(`/restaurant_areas?restaurant_id=eq.${who.rid}&select=id,name,seats,tables,is_active,sort_order&order=sort_order.asc,id.asc`),
    sb('/rpc/hf_day_counts', { method: 'POST',
       body: JSON.stringify({ p_restaurant: who.rid, p_from: lastMonthStart, p_to: addDays(today, 30) }) }),
  ]);
  if (!hours.ok || !closures.ok || !areas.ok) {
    return res.status(502).json({ error: 'Could not read the settings (the database answered '
      + [hours, closures, areas].find((x) => !x.ok).status + ').' });
  }
  // r46: rooms drawn on the table map take their seats and tables from the drawing (before migration 32: none)
  const plans = await sb(`/floor_plans?restaurant_id=eq.${who.rid}&select=area_id`);
  const drawn = new Set(plans.ok && Array.isArray(plans.data) ? plans.data.map((x) => Number(x.area_id)) : []);


  // A closed day takes away its service, 5 AM to 5 AM: the tables counted are
  // that day's and the small hours after it, not the night before's.
  const closureList = closures.data || [];
  let booked = {};
  if (closureList.length) {
    const dates = [...new Set(closureList.flatMap((c) => [c.closure_date, addDays(c.closure_date, 1)]))];
    const hits = await sb(`/reservations?restaurant_id=eq.${who.rid}&status=in.(booked,seated)` +
                          `&local_date=in.(${dates.join(',')})&select=local_date,local_time&limit=2000`);
    const rows = hits.ok && Array.isArray(hits.data) ? hits.data : [];
    closureList.forEach((c) => { booked[c.closure_date] = rows.filter((h) => inServiceDay(h, c.closure_date)).length; });
  }

  const dayRows = counts.ok && Array.isArray(counts.data) ? counts.data.map(dressDay) : [];
  const sum = (from, to) => dayRows.filter((d) => d.date >= from && d.date <= to).reduce((t, d) => ({
    tables: t.tables + d.tables, people: t.people + d.people, arrived: t.arrived + d.arrived,
    noShows: t.noShows + d.noShows, cancelled: t.cancelled + d.cancelled,
  }), { tables: 0, people: 0, arrived: 0, noShows: 0, cancelled: 0 });

  const st = s.settings;
  const [loyalty, grade, requestMail, social, googleRating] = await Promise.all([
    staffLoyalty(who.rid).catch(() => ({ ready: false })),
    gradeOf(who.rid, s.timezone).catch(() => ({ ready: false })),
    who.canEdit ? requestMailOut(who.rid, st).catch(() => null) : null,
    socialOf(who.rid, s.timezone).catch(() => ({ ready: false })),           // r52
    googleRatingOf(who.rid, s.timezone).catch(() => ({ ready: false, place: false })),   // r69
  ]);
  return res.status(200).json({
    success: true, level: who.level, canEdit: who.canEdit, today, timezone: s.timezone, loyalty, grade,
    requestMail, social, googleRating,
    restaurant: { id: s.loaded.restaurant.id, name: s.loaded.restaurant.name },
    rules: rulesOut(st),
    email: { ready: !!st.email_from_address, from: st.email_from_address || null },
    hours: (hours.data || []).map((h) => ({ weekday: h.weekday, opens: String(h.opens_at).slice(0, 5), closes: String(h.closes_at).slice(0, 5) })),
    closures: closureList.map((c) => ({
      date: c.closure_date, opens: c.opens_at ? String(c.opens_at).slice(0, 5) : null,
      closes: c.closes_at ? String(c.closes_at).slice(0, 5) : null, reason: c.reason || null,
      bookedTables: booked[c.closure_date] || 0,
    })),
    areas: (areas.data || []).map((a) => ({ id: a.id, name: a.name, seats: a.seats, tables: a.tables, active: !!a.is_active, drawn: drawn.has(Number(a.id)) })),
    numbers: counts.ok ? {
      thisMonth: { from: monthStart, to: today, ...sum(monthStart, today) },
      lastMonth: { from: lastMonthStart, to: addDays(monthStart, -1), ...sum(lastMonthStart, addDays(monthStart, -1)) },
      next30:    { from: addDays(today, 1), to: addDays(today, 30), ...sum(addDays(today, 1), addDays(today, 30)) },
    } : null,
  });
}

function rulesOut(st) {
  return {
    enabled: !!st.is_enabled, emailEnabled: !!st.email_enabled, autoReleaseLate: !!st.auto_release_late,
    slotMinutes: st.slot_minutes, holdMinutes: st.hold_minutes, lastSeatingMinutes: st.last_seating_minutes,
    leadMinutes: st.lead_minutes, bookAheadDays: st.book_ahead_days, maxPartyInstant: st.max_party_instant,
    maxPartyRequest: st.max_party_request, graceMinutes: st.grace_minutes,
  };
}

// The same limits the database checks, so the manager hears a sentence instead
// of a constraint name.
const NUMBER_RULES = {
  holdMinutes:        ['hold_minutes', 30, 300, 'A table is held between 30 and 300 minutes.'],
  lastSeatingMinutes: ['last_seating_minutes', 0, 240, 'The last booking can be up to 240 minutes before closing.'],
  leadMinutes:        ['lead_minutes', 0, 1440, 'The notice a guest must give is between 0 and 1440 minutes.'],
  bookAheadDays:      ['book_ahead_days', 1, 365, 'Guests can book between 1 and 365 days ahead.'],
  maxPartyInstant:    ['max_party_instant', 1, 50, 'Instant booking is for 1 to 50 people.'],
  maxPartyRequest:    ['max_party_request', 1, 500, 'A request can be for up to 500 people.'],
  graceMinutes:       ['grace_minutes', 0, 240, 'The wait for a late guest is between 0 and 240 minutes.'],
};
const SWITCH_RULES = { enabled: 'is_enabled', emailEnabled: 'email_enabled', autoReleaseLate: 'auto_release_late' };

async function saveRules(req, res, body, tasterId) {
  const who = await gate(res, tasterId, body.restaurantId, LEVEL.manager, req);
  if (!who) return;
  const s = await settingsFor(res, who.rid);
  if (!s) return;
  const input = body.rules && typeof body.rules === 'object' ? body.rules : {};
  const patch = {};

  for (const [key, column] of Object.entries(SWITCH_RULES)) {
    if (key in input) {
      if (typeof input[key] !== 'boolean') return res.status(400).json({ error: 'A switch is on or off.' });
      patch[column] = input[key];
    }
  }
  for (const [key, [column, min, max, message]] of Object.entries(NUMBER_RULES)) {
    if (key in input) {
      const n = Number(input[key]);
      if (!Number.isInteger(n) || n < min || n > max) return res.status(400).json({ error: message });
      patch[column] = n;
    }
  }
  if ('slotMinutes' in input) {
    const n = Number(input.slotMinutes);
    if (![15, 20, 30, 60].includes(n)) return res.status(400).json({ error: 'Times are offered every 15, 20, 30 or 60 minutes.' });
    patch.slot_minutes = n;
  }
  if (!Object.keys(patch).length) return res.status(400).json({ error: 'Nothing to save.' });

  const merged = { ...s.settings, ...patch };
  if (merged.max_party_request <= merged.max_party_instant) {
    return res.status(400).json({ error: 'The biggest request must be larger than the biggest instant booking.' });
  }
  if (patch.email_enabled === true && !s.settings.email_from_address) {
    return res.status(409).json({ error: 'Emails are not set up for this restaurant yet. Ask Seb\'s Analytics to set up its sending address.' });
  }

  patch.updated_at = new Date().toISOString();
  patch.updated_by = tasterId;
  const saved = await sb(`/restaurant_booking_settings?restaurant_id=eq.${who.rid}`, {
    method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify(patch),
  });
  if (!saved.ok || !Array.isArray(saved.data) || !saved.data.length) {
    console.error('[staff:rules] save failed', who.rid, saved.status);
    return res.status(502).json({ error: 'Could not save the rules (the database answered ' + saved.status + ').' });
  }
  console.log('[staff:rules] taster', tasterId, 'changed', Object.keys(patch).join(','), 'at', who.rid);
  const what = describeRules(s.settings, patch);
  if (what) await tellChange(who.rid, tasterId, what, { go: 'map' });        // r48: the rules are on the map now
  return res.status(200).json({ success: true, rules: rulesOut(saved.data[0]) });
}

// ── WHO HEARS ABOUT A BIG-PARTY REQUEST (r42) ─────────────────────────────────
// Sebastian (22 Oct): when a guest sends a big-party request, the restaurant
// gets an email. The restaurant chooses who: all its owners and managers (the
// email on each one's account), and/or up to 5 other addresses.
const MAX_REQUEST_MAIL = 5;
const MAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/;
export function cleanMail(value) {
  const text = String(value || '').trim().toLowerCase();
  return text.length <= 120 && MAIL_RE.test(text) ? text : null;
}

// The owners and managers of a restaurant, with the email on their account.
async function teamMail(rid) {
  const roles = await sb(`/restaurant_roles?restaurant_id=eq.${Number(rid)}&role=in.(owner,manager)&select=taster_id,role`);
  const list = roles.ok && Array.isArray(roles.data) ? roles.data : [];
  if (!list.length) return [];
  const ids = [...new Set(list.map((r) => Number(r.taster_id)))];
  const people = await sb(`/tasters?id=in.(${ids.join(',')})&select=id,first_name,username,email`);
  const byId = {};
  (people.ok && Array.isArray(people.data) ? people.data : []).forEach((t) => { byId[t.id] = t; });
  const rank = { owner: 2, manager: 1 };
  const best = {};
  list.forEach((r) => { if (!best[r.taster_id] || rank[r.role] > rank[best[r.taster_id]]) best[r.taster_id] = r.role; });
  return ids.filter((id) => byId[id]).map((id) => ({
    id, role: best[id], name: String(byId[id].first_name || '').trim().split(/\s+/)[0] || 'Someone',
    handle: byId[id].username || null, email: cleanMail(byId[id].email),
  })).sort((a, b) => rank[b.role] - rank[a.role] || a.name.localeCompare(b.name));
}

// Who gets the email about a new request: the addresses, without repeats. [] when nobody.
export async function requestMailList(rid, st) {
  if (!st || !('request_mail_to' in st)) return [];          // before migration 29
  const out = [];
  if (st.request_mail_staff !== false) (await teamMail(rid)).forEach((p) => { if (p.email) out.push(p.email); });
  (Array.isArray(st.request_mail_to) ? st.request_mail_to : []).forEach((e) => { const c = cleanMail(e); if (c) out.push(c); });
  return [...new Set(out)].slice(0, 12);
}

// For Settings (managers and up): the switch, the addresses, and the team —
// names and whether each has an email on the account, never the address itself.
async function requestMailOut(rid, st) {
  if (!st || !('request_mail_to' in st)) return { ready: false, migration: false };
  const team = await teamMail(rid);
  return {
    ready: !!(st.email_enabled && st.email_from_address),
    staff: st.request_mail_staff !== false,
    to: Array.isArray(st.request_mail_to) ? st.request_mail_to : [],
    team: team.map((p) => ({ name: p.name, handle: p.handle, role: p.role, hasEmail: !!p.email })),
    max: MAX_REQUEST_MAIL,
  };
}

async function saveRequestMail(req, res, body, tasterId) {
  const who = await gate(res, tasterId, body.restaurantId, LEVEL.manager, req);
  if (!who) return;
  const s = await settingsFor(res, who.rid);
  if (!s) return;
  if (!('request_mail_to' in s.settings)) {
    return res.status(503).json({ error: 'This needs migration 29 first (Supabase, SQL editor).' });
  }
  if (typeof body.staff !== 'boolean') return res.status(400).json({ error: 'The switch is on or off.' });
  const raw = Array.isArray(body.to) ? body.to : [];
  if (raw.length > MAX_REQUEST_MAIL) return res.status(400).json({ error: `Up to ${MAX_REQUEST_MAIL} other addresses.` });
  const to = [];
  for (const e of raw) {
    const c = cleanMail(e);
    if (!c) return res.status(400).json({ error: `"${String(e || '').slice(0, 60)}" is not an email address.`, bad: String(e || '').slice(0, 120) });
    if (!to.includes(c)) to.push(c);
  }
  const saved = await sb(`/restaurant_booking_settings?restaurant_id=eq.${who.rid}`, {
    method: 'PATCH', headers: { Prefer: 'return=representation' },
    body: JSON.stringify({ request_mail_staff: body.staff, request_mail_to: to, updated_at: new Date().toISOString(), updated_by: tasterId }),
  });
  if (!saved.ok || !Array.isArray(saved.data) || !saved.data.length) {
    return res.status(502).json({ error: 'Could not save it (the database answered ' + saved.status + ').' });
  }
  console.log('[staff:request-mail] taster', tasterId, 'set', body.staff ? 'team on' : 'team off', to.length, 'addresses at', who.rid);
  const before = Array.isArray(s.settings.request_mail_to) ? s.settings.request_mail_to : [];
  const parts = [];
  if ((s.settings.request_mail_staff !== false) !== body.staff) parts.push(`owners and managers ${body.staff ? 'on' : 'off'}`);
  if (JSON.stringify([...before].sort()) !== JSON.stringify([...to].sort())) parts.push(`other addresses ${before.length} → ${to.length}${before.length === to.length ? ' (changed)' : ''}`);
  if (parts.length) await tellChange(who.rid, tasterId, `changed who gets the emails about big parties: ${parts.join('; ')}`, { go: 'settings' });
  return res.status(200).json({ success: true, requestMail: await requestMailOut(who.rid, saved.data[0]) });
}

// ── OPENING HOURS ─────────────────────────────────────────────────────────────
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;
const toMin = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));

export function checkHours(list) {
  if (!Array.isArray(list)) return { error: 'The hours must be a list.' };
  if (!list.length) return { error: 'Every day closed? Switch Online booking off instead, so guests are told to call.' };
  if (list.length > 28) return { error: 'At most four services a day.' };
  const byDay = {};
  const clean = [];
  for (const h of list) {
    const weekday = Number(h && h.weekday);
    const opens = String(h && h.opens || ''), closes = String(h && h.closes || '');
    if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) return { error: 'A day of the week is missing.' };
    if (!CLOCK.test(opens) || !CLOCK.test(closes)) return { error: 'Every service needs an opening and a closing time.' };
    if (opens === closes) return { error: 'A service cannot open and close at the same time.' };
    const start = toMin(opens);
    const end = toMin(closes) > start ? toMin(closes) : toMin(closes) + 1440;   // after midnight
    (byDay[weekday] = byDay[weekday] || []).push([start, end]);
    clean.push({ weekday, opens, closes });
  }
  for (const [weekday, spans] of Object.entries(byDay)) {
    if (spans.length > 4) return { error: 'At most four services a day.' };
    spans.sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < spans.length; i++) {
      if (spans[i][0] < spans[i - 1][1]) {
        return { error: `Two services overlap on ${WEEKDAYS[weekday]}. Make one end before the next begins.` };
      }
    }
  }
  return { hours: clean };
}
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
// The same week, whatever order it is written in.
function hoursKey(list) {
  return (Array.isArray(list) ? list : []).map((h) => `${Number(h && h.weekday)}|${String(h && h.opens || '').slice(0, 5)}|${String(h && h.closes || '').slice(0, 5)}`)
    .sort().join(',');
}

async function saveHours(req, res, body, tasterId) {
  const who = await gate(res, tasterId, body.restaurantId, LEVEL.manager, req);
  if (!who) return;
  const checked = checkHours(body.hours);
  if (checked.error) return res.status(400).json({ error: checked.error });

  // The page sends the hours its editor started from. If someone else saved
  // different hours in the meantime, this save would silently undo theirs: say
  // so and send theirs back instead. (r43: read every time, for the notification.)
  const now = await sb(`/restaurant_hours?restaurant_id=eq.${who.rid}&select=weekday,opens_at,closes_at`);
  const current = now.ok && Array.isArray(now.data)
    ? now.data.map((h) => ({ weekday: h.weekday, opens: String(h.opens_at).slice(0, 5), closes: String(h.closes_at).slice(0, 5) })) : null;
  if (Array.isArray(body.base)) {
    if (!current) {
      return res.status(502).json({ error: 'Could not read the hours (the database answered ' + now.status + '). Nothing was changed.' });
    }
    if (hoursKey(current) !== hoursKey(body.base)) {
      return res.status(409).json({
        error: 'Someone else changed the hours a moment ago. Their hours are on the screen now; make your change again.',
        hours: current.sort((a, b) => a.weekday - b.weekday || a.opens.localeCompare(b.opens)),
      });
    }
  }

  const saved = await sb('/rpc/hf_set_hours', {
    method: 'POST', body: JSON.stringify({ p_restaurant: who.rid, p_hours: checked.hours, p_by: tasterId }),
  });
  if (!saved.ok) {
    console.error('[staff:hours] save failed', who.rid, saved.status);
    return res.status(502).json({
      error: 'Could not save the hours (the database answered ' + saved.status + '). Nothing was changed. '
           + (saved.status === 404 ? 'That usually means migration 17 has not been run yet.' : ''),
    });
  }
  console.log('[staff:hours] taster', tasterId, 'saved', checked.hours.length, 'services at', who.rid);
  const what = current ? describeHours(current, checked.hours) : 'changed the opening hours';
  if (what) await tellChange(who.rid, tasterId, what, { go: 'settings' });
  return res.status(200).json({ success: true, hours: checked.hours });
}

// ── HOLIDAYS AND SPECIAL DAYS ─────────────────────────────────────────────────
async function closure(req, res, body, tasterId) {
  const who = await gate(res, tasterId, body.restaurantId, LEVEL.manager, req);
  if (!who) return;
  const s = await settingsFor(res, who.rid);
  if (!s) return;
  const today = todayIn(s.timezone);
  const date = cleanDate(body.date);
  if (!date) return res.status(400).json({ error: 'Pick the day.' });

  if (body.op === 'remove') {
    const gone = await sb(`/restaurant_closures?restaurant_id=eq.${who.rid}&closure_date=eq.${date}`, {
      method: 'DELETE', headers: { Prefer: 'return=representation' },
    });
    if (!gone.ok) return res.status(502).json({ error: 'Could not remove that day (the database answered ' + gone.status + ').' });
    if (Array.isArray(gone.data) && gone.data.length) {
      await tellChange(who.rid, tasterId, `removed the special day ${dayWords(date)}: open as usual`, { go: 'settings' });
    }
    return res.status(200).json({ success: true, removed: date });
  }
  if (body.op !== 'add') return res.status(400).json({ error: 'Add or remove?' });

  if (date < today) return res.status(400).json({ error: 'That day has already passed.' });
  if (date > addDays(today, 730)) return res.status(400).json({ error: 'Pick a day within the next two years.' });
  const opens = body.opens ? String(body.opens) : null;
  const closes = body.closes ? String(body.closes) : null;
  if ((opens === null) !== (closes === null)) return res.status(400).json({ error: 'Give both an opening and a closing time, or neither for a day off.' });
  if (opens && (!CLOCK.test(opens) || !CLOCK.test(closes) || opens === closes)) {
    return res.status(400).json({ error: 'Those special hours are not valid times.' });
  }

  const saved = await sb('/restaurant_closures?on_conflict=restaurant_id,closure_date', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
    body: JSON.stringify({ restaurant_id: who.rid, closure_date: date, opens_at: opens, closes_at: closes,
                           reason: cleanText(body.reason, 80), created_by: tasterId }),
  });
  if (!saved.ok) {
    console.error('[staff:closure] save failed', who.rid, saved.status);
    return res.status(502).json({ error: 'Could not save that day (the database answered ' + saved.status + ').' });
  }
  // Closing a day does not cancel the tables already booked on it. The manager
  // is told how many, so they can call those guests.
  const hits = await sb(`/reservations?restaurant_id=eq.${who.rid}&local_date=in.(${date},${addDays(date, 1)})` +
                        '&status=in.(booked,seated)&select=id,local_date,local_time&limit=1000');
  const bookedTables = hits.ok && Array.isArray(hits.data) ? hits.data.filter((h) => inServiceDay(h, date)).length : 0;
  const why = cleanText(body.reason, 80);
  await tellChange(who.rid, tasterId, (opens ? `set special hours on ${dayWords(date)}: ${clock12(opens)}–${clock12(closes)}` : `closed the restaurant on ${dayWords(date)}`)
    + (why ? ` (${why})` : '') + (bookedTables ? ` · ${bookedTables} table${bookedTables === 1 ? '' : 's'} already booked` : ''), { go: 'settings' });
  return res.status(200).json({ success: true, date, opens, closes, bookedTables });
}

// ── ROOMS ─────────────────────────────────────────────────────────────────────
async function area(req, res, body, tasterId) {
  const who = await gate(res, tasterId, body.restaurantId, LEVEL.manager, req);
  if (!who) return;
  const name = String(body.name || '').trim().replace(/\s+/g, ' ').replace(/[<>"]/g, '');
  if (name.length < 2 || name.length > 40) return res.status(400).json({ error: 'A room name is 2 to 40 letters.' });
  // r48 (Sebastian, 30 Oct 16:42: "the number of tables depends on the number of tables you draw"): seats and
  // tables are never typed any more. A new room starts with none (draw it); a room keeps what it has (its drawing's,
  // or — not drawn yet — what it had before r48) until it is drawn. Whatever a page sends for them is not used.
  let seats = 0, tables = 0;
  const active = body.active !== false;

  if (body.op === 'add') {
    const made = await sb('/restaurant_areas', {
      method: 'POST', headers: { Prefer: 'return=representation' },
      body: JSON.stringify({ restaurant_id: who.rid, name, seats, tables, is_active: active, sort_order: 100 }),
    });
    if (made.status === 409) return res.status(409).json({ error: `There is already a room called "${name}".` });
    if (!made.ok) return res.status(502).json({ error: 'Could not add the room (the database answered ' + made.status + ').' });
    await tellChange(who.rid, tasterId, `added the room ${name}${active ? '' : ' (closed)'}: draw it on the map`, { go: 'map' });
    return res.status(200).json({ success: true, area: outArea(made.data[0]) });
  }
  if (body.op !== 'save') return res.status(400).json({ error: 'Add or save?' });

  const id = Number(body.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Which room?' });
  if (!active) {
    // Switching off the last open room would make every time "full" online.
    const open = await sb(`/restaurant_areas?restaurant_id=eq.${who.rid}&is_active=eq.true&id=neq.${id}&select=id&limit=1`);
    if (open.ok && Array.isArray(open.data) && !open.data.length) {
      return res.status(409).json({ error: 'Keep at least one room open, or switch Online booking off instead.' });
    }
  }
  // r43: as it was, for the notification
  const was = await sb(`/restaurant_areas?id=eq.${id}&restaurant_id=eq.${who.rid}&select=name,seats,tables,is_active`);
  const prev = was.ok && Array.isArray(was.data) ? was.data[0] || null : null;
  if (!prev) return res.status(404).json({ error: 'That room is not there any more.' });
  // r46: a room drawn on the table map counts what is drawn. r48: no room's seats or tables are typed: they stay.
  const plan = await sb(`/floor_plans?area_id=eq.${id}&restaurant_id=eq.${who.rid}&select=area_id`);
  const isDrawn = plan.ok && Array.isArray(plan.data) && plan.data.length > 0;
  seats = Number(prev.seats); tables = Number(prev.tables);
  // restaurant_id in the filter as well as the id: a room of another restaurant
  // is simply not found.
  const saved = await sb(`/restaurant_areas?id=eq.${id}&restaurant_id=eq.${who.rid}`, {
    method: 'PATCH', headers: { Prefer: 'return=representation' },
    body: JSON.stringify({ name, seats, tables, is_active: active }),
  });
  if (saved.status === 409) return res.status(409).json({ error: `There is already a room called "${name}".` });
  if (!saved.ok) return res.status(502).json({ error: 'Could not save the room (the database answered ' + saved.status + ').' });
  if (!Array.isArray(saved.data) || !saved.data.length) return res.status(404).json({ error: 'That room is not there any more.' });
  if (prev) {
    const parts = [];
    if (prev.name !== name) parts.push(`renamed to ${name}`);
    if (!!prev.is_active !== active) parts.push(active ? 'open for bookings' : 'closed for bookings');
    if (parts.length) await tellChange(who.rid, tasterId, `changed the room ${prev.name}: ${parts.join('; ')}`, { go: 'map' });
  }
  return res.status(200).json({ success: true, area: outArea(saved.data[0], isDrawn) });
}

function outArea(a, drawn = false) {
  return { id: a.id, name: a.name, seats: a.seats, tables: a.tables, active: !!a.is_active, drawn: !!drawn };
}

// ── DATES ─────────────────────────────────────────────────────────────────────
export function addDays(date, n) {
  const d = new Date(date + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function addMonths(date, n) {
  const d = new Date(date + 'T12:00:00Z');
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString().slice(0, 10);
}
function daysBetween(a, b) {
  return Math.round((new Date(b + 'T12:00:00Z') - new Date(a + 'T12:00:00Z')) / 86400000);
}
