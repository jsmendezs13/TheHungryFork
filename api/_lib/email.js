// api/_lib/email.js
//
// The emails a guest gets about a table: the confirmation, the reminder the day
// before, and inside both a link that cancels the table without logging in —
// and, since r21, one that opens the table's conversation with the restaurant.
// A guest without an account also gets one email when the restaurant first
// answers them (answerEmail).
//
// One Resend account (Seb's Analytics) sends for every restaurant. What the
// guest sees — the name, the address, where a reply goes — is a setting of the
// restaurant (migration 16), so a table at The Hungry Fork is confirmed by The
// Hungry Fork, from its own domain.
//
// Two rules hold everywhere in here:
//
//   · An email never decides whether a booking happened. If Resend is down,
//     the key is missing or the domain is not verified yet, the guest still has
//     the table and the screen still shows the code; only the email is missing,
//     and the reason is written on the booking (email_error).
//   · Nothing from the guest is trusted as HTML. Their name and notes are
//     escaped before they go anywhere near a template.
//
// Resend is called with fetch rather than its npm package, so package.json does
// not change and there is nothing new to install on Vercel.

import crypto from 'node:crypto';
import { sb } from './roles.js';
import { siteUrlOf } from './sites.js';          // r72: the restaurant's own address, never another's

const RESEND_URL = 'https://api.resend.com/emails';
const SEND_TIMEOUT_MS = 6000;

// ── is there anything to send with? ──────────────────────────────────────────
export function emailReady(settings) {
  return Boolean(
    process.env.RESEND_API_KEY &&
    settings && settings.email_enabled && settings.email_from_address
  );
}

// "The Hungry Fork <reservations@send.thehungryfork.fun>". The name is cleaned
// of anything that could break the header — a restaurant called
// 'Joe's "Place"' must not turn into two addresses.
export function senderFor(settings, restaurant) {
  const rawName = (settings && settings.email_from_name) || (restaurant && restaurant.name) || 'Reservations';
  const name = String(rawName).replace(/[<>"\\\r\n]/g, '').trim().slice(0, 80) || 'Reservations';
  return {
    // Quoted, so a name with a full stop or a comma ("Joe's Diner, Inc.") is
    // still one name and not the start of a second address.
    from: `"${name}" <${settings.email_from_address}>`,
    replyTo: settings.email_reply_to || null,
    name,
  };
}

// ── the guest's address ──────────────────────────────────────────────────────
// Only a plain address is ever sent to. The booking form accepts looser text,
// and 'name<v@gmail.com>' would reach v@gmail.com while counting as a different
// address for the cap below.
export function sendableAddress(value) {
  const text = String(value || '').trim().toLowerCase();
  return text.length <= 120 && /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(text) ? text : null;
}
// The mailbox behind an address, for counting: v+1@gmail.com, v.ictim@gmail.com
// and victim@googlemail.com all land in one inbox, so they share one limit.
export function mailboxKey(address) {
  const [local = '', domain = ''] = String(address || '').toLowerCase().split('@');
  let user = local.split('+')[0];
  let host = domain;
  if (host === 'googlemail.com') host = 'gmail.com';
  if (host === 'gmail.com') user = user.replace(/\./g, '');
  return `${user}@${host}`;
}
// The greeting uses the first name only when it looks like a name. Whatever a
// stranger types into "name" otherwise lands, signed, in someone's inbox — and
// 'https://evil.example' would become a clickable link there.
export function greetingName(guestName) {
  const first = String(guestName || '').trim().split(/\s+/)[0] || '';
  return /^\p{L}[\p{L}'\u2019-]{0,29}$/u.test(first) ? first : '';
}

// ── the cancel link ──────────────────────────────────────────────────────────
// 24 random bytes: 192 bits, which nobody guesses. The link carries the token;
// the database keeps only its SHA-256, so reading the database is not enough
// to cancel anybody's table.
export function hashToken(token) {
  return crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
}
export function newLinkToken() {
  const token = crypto.randomBytes(24).toString('base64url');
  return { token, hash: hashToken(token) };
}
export function cleanToken(value) {
  const text = String(value || '').trim();
  return /^[A-Za-z0-9_-]{32}$/.test(text) ? text : null;
}
export async function saveLink(reservationId, hash, purpose) {
  const saved = await sb('/reservation_links', {
    method: 'POST',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({ token_hash: hash, reservation_id: reservationId, purpose }),
  });
  return saved.ok;
}
// The token goes after #, not ?, so a browser never sends it to a web server.
// (Resend does keep a copy of each email it sends, link included, for a while —
// which is why a link also stops working, 90 days after the table, when the
// table's conversation is deleted.)
export function cancelUrl(settings, token) {
  const site = siteUrlOf(settings);
  return `${site}/reservations#cancel=${token}`;
}
// The same table with its conversation open: "Write to the restaurant".
export function talkUrl(settings, token) {
  const site = siteUrlOf(settings);
  return `${site}/reservations#talk=${token}`;
}

// ── sending ──────────────────────────────────────────────────────────────────
// Never throws. Returns { ok, id } or { ok:false, status, error } in words.
export async function sendEmail({ from, to, replyTo, subject, html, text, attachments, idempotencyKey, tags, timeoutMs }) {
  const key = process.env.RESEND_API_KEY;
  if (!key) return { ok: false, status: 0, error: 'RESEND_API_KEY is not set in Vercel' };

  const payload = { from, to: [to], subject, html, text };
  if (replyTo) payload.reply_to = replyTo;
  if (attachments && attachments.length) payload.attachments = attachments;
  if (tags && tags.length) payload.tags = tags;

  const headers = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
  // Resend keeps these for 24 hours: the same key twice sends one email.
  if (idempotencyKey) headers['Idempotency-Key'] = String(idempotencyKey).slice(0, 256);

  const abort = new AbortController();
  const limit = timeoutMs || SEND_TIMEOUT_MS;
  const timer = setTimeout(() => abort.abort(), limit);
  try {
    const res = await fetch(RESEND_URL, { method: 'POST', headers, body: JSON.stringify(payload), signal: abort.signal });
    let data = {};
    try { data = await res.json(); } catch { /* an empty or non-JSON answer */ }
    if (res.ok && data && data.id) return { ok: true, id: data.id };
    // 409 with one of these names is Resend saying "this idempotency key is
    // already used". It is NOT a delivery: the caller decides what it means.
    const duplicate = res.status === 409 && data &&
      (data.name === 'invalid_idempotent_request' || data.name === 'concurrent_idempotent_requests');
    return { ok: false, status: res.status, duplicate: Boolean(duplicate), error: describeFailure(res.status, data) };
  } catch (err) {
    // A timeout is not a "no": Resend may have sent it and not answered in time.
    if (err && err.name === 'AbortError') {
      return { ok: false, status: 0, timedOut: true, error: `Resend did not answer in ${Math.round(limit / 1000)} seconds — it may have been sent` };
    }
    return { ok: false, status: 0, error: 'Could not reach Resend' };
  } finally {
    clearTimeout(timer);
  }
}

// What went wrong, in the words Sebastian will read on the booking row.
function describeFailure(status, data) {
  const said = data && (data.message || data.error || data.name);
  const hint =
    status === 401 ? 'the API key is wrong' :
    status === 403 ? 'the domain is not verified in Resend yet, or the key may not send from it' :
    status === 409 ? 'Resend has already had an email with this key' :
    status === 422 ? 'Resend refused the email' :
    status === 429 ? 'too many emails — the free plan allows 100 a day' :
    status >= 500  ? 'Resend is having trouble' : 'unexpected answer';
  return (`Resend ${status}: ${hint}` + (said ? ` (${String(said).slice(0, 160)})` : '')).slice(0, 300);
}

// ── words and dates ──────────────────────────────────────────────────────────
export function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Everything about "when", in the restaurant's own time zone.
export function whenIn(timezone, iso) {
  const d = new Date(iso);
  const f = (opts) => new Intl.DateTimeFormat('en-US', { timeZone: timezone, ...opts }).format(d);
  return {
    long:    f({ weekday: 'long', month: 'long', day: 'numeric' }),          // Wednesday, September 23
    short:   f({ weekday: 'short', month: 'short', day: 'numeric' }),        // Wed, Sep 23
    time:    f({ hour: 'numeric', minute: '2-digit', hour12: true }),        // 7:00 PM
    ymd:     new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d),
  };
}
// "Today" or "Tomorrow" if it is, otherwise the weekday — for the reminder.
export function relativeDay(timezone, iso, now = new Date()) {
  const ymd = (x) => new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(x);
  const target = ymd(new Date(iso));
  const today = ymd(now);
  const [y, m, d] = today.split('-').map(Number);
  const tomorrow = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
  if (target === today) return 'Today';
  if (target === tomorrow) return 'Tomorrow';
  return new Intl.DateTimeFormat('en-US', { timeZone: timezone, weekday: 'long' }).format(new Date(iso));
}

// ── the calendar file ────────────────────────────────────────────────────────
// The same file the booking screen offers, attached to the confirmation so the
// guest can add the table from their inbox too.
export function icsFor({ code, startIso, minutes, restaurant, party, siteHost }) {
  const start = new Date(startIso);
  const end = new Date(start.getTime() + (minutes || 90) * 60000);
  const stamp = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const esc = (s) => String(s || '').replace(/([,;\\])/g, '\\$1').replace(/\r?\n/g, '\\n');
  // RFC 5545: a line longer than 75 octets continues on the next line after a
  // space. Some phones refuse the whole file otherwise.
  const fold = (line) => {
    const out = []; let cur = '';
    for (const ch of line) {
      if (Buffer.byteLength(cur + ch, 'utf8') > (out.length ? 74 : 75)) { out.push(cur); cur = ''; }
      cur += ch;
    }
    out.push(cur);
    return out.join('\r\n ');
  };
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Seb\'s Analytics//Reservations//EN', 'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${code}@${siteHost || 'thehungryfork.fun'}`,
    `DTSTAMP:${stamp(new Date())}`,
    `DTSTART:${stamp(start)}`,
    `DTEND:${stamp(end)}`,
    `SUMMARY:${esc(`Table for ${party} at ${restaurant.name}`)}`,
    `LOCATION:${esc(restaurant.address || restaurant.name)}`,
    `DESCRIPTION:${esc(`Booking code ${code}` + (restaurant.phone ? `. Restaurant: ${restaurant.phone}` : ''))}`,
    'END:VEVENT', 'END:VCALENDAR',
  ].map(fold).join('\r\n') + '\r\n';
}

// ── the two emails ───────────────────────────────────────────────────────────
// Plain HTML with inline styles and tables, because that is what every inbox —
// Gmail, Outlook, Apple Mail, a phone in dark mode — draws the same way. Light
// on purpose: a dark email is repainted unpredictably by dark-mode inboxes.
const INK = '#2B211A', MUTED = '#6F6255', RED = '#C8261B', PAPER = '#FCF9F4', LINE = '#E9E0D3', HEAD = '#1E1714';

function layout({ preheader, restaurantName, heading, intro, when, rows, notice, share, write, button, footer, qr, tickets }) {
  const e = escapeHtml;
  const rowHtml = rows.map(([label, value, strong]) =>
    `<tr><td style="padding:9px 0;border-top:1px solid ${LINE};font:13px/1.4 Arial,Helvetica,sans-serif;color:${MUTED};width:110px;vertical-align:top;">${e(label)}</td>` +
    `<td style="padding:9px 0;border-top:1px solid ${LINE};font:${strong ? 'bold 15px' : '15px'}/1.4 Arial,Helvetica,sans-serif;color:${INK};letter-spacing:${strong ? '.06em' : '0'};">${value}</td></tr>`
  ).join('');
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light">
<title>${e(heading)}</title></head>
<body style="margin:0;padding:0;background:${PAPER};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:${PAPER};">${e(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${PAPER};">
<tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border:1px solid ${LINE};border-radius:14px;overflow:hidden;">
  <tr><td style="background:${HEAD};padding:20px 24px;text-align:center;font:600 22px/1.2 Georgia,'Times New Roman',serif;color:#FCF9F4;letter-spacing:.02em;">${e(restaurantName)}</td></tr>
  <tr><td style="padding:26px 24px 8px;">
    <p style="margin:0 0 6px;font:bold 11px/1.4 Arial,Helvetica,sans-serif;letter-spacing:.2em;text-transform:uppercase;color:${RED};">${e(heading)}</p>
    <p style="margin:0 0 18px;font:15px/1.5 Arial,Helvetica,sans-serif;color:${INK};">${intro}</p>
    <p style="margin:0;font:600 26px/1.25 Georgia,'Times New Roman',serif;color:${INK};">${e(when.long)}</p>
    <p style="margin:2px 0 16px;font:600 26px/1.25 Georgia,'Times New Roman',serif;color:${RED};">${e(when.time)}</p>
    ${qr ? qrBlock(qr) : ''}${tickets ? ticketBlocks(tickets) : ''}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rowHtml}</table>
  </td></tr>
  ${notice ? `<tr><td style="padding:10px 24px 4px;font:14px/1.5 Arial,Helvetica,sans-serif;color:${MUTED};">${notice}</td></tr>` : ''}${share ? `<tr><td style="padding:18px 24px 4px;">
    <p style="margin:0 0 10px;font:14px/1.5 Arial,Helvetica,sans-serif;color:${INK};">${share.lead}</p>
    <a href="${e(share.href)}" style="display:inline-block;padding:13px 22px;background:${INK};border:1px solid ${INK};border-radius:999px;font:bold 13px/1 Arial,Helvetica,sans-serif;letter-spacing:.08em;text-transform:uppercase;color:#ffffff;text-decoration:none;">${e(share.label)}</a>
  </td></tr>` : ''}
  ${write ? `<tr><td style="padding:18px 24px 4px;">
    <p style="margin:0 0 10px;font:14px/1.5 Arial,Helvetica,sans-serif;color:${INK};">${write.lead}</p>
    <a href="${e(write.href)}" style="display:inline-block;padding:13px 22px;background:${RED};border:1px solid ${RED};border-radius:999px;font:bold 13px/1 Arial,Helvetica,sans-serif;letter-spacing:.08em;text-transform:uppercase;color:#ffffff;text-decoration:none;">${e(write.label)}</a>
  </td></tr>` : ''}
  ${button ? `<tr><td style="padding:18px 24px 26px;">
    <p style="margin:0 0 10px;font:14px/1.5 Arial,Helvetica,sans-serif;color:${INK};">${button.lead}</p>
    <a href="${e(button.href)}" style="display:inline-block;padding:12px 22px;border:1px solid ${RED};border-radius:999px;font:bold 13px/1 Arial,Helvetica,sans-serif;letter-spacing:.08em;text-transform:uppercase;color:${RED};text-decoration:none;">${e(button.label)}</a>
  </td></tr>` : '<tr><td style="padding:0 0 18px;"></td></tr>'}
</table>
<p style="max-width:520px;margin:14px auto 0;font:12px/1.5 Arial,Helvetica,sans-serif;color:${MUTED};text-align:center;">${footer}</p>
</td></tr></table>
</body></html>`;
}

// The table's QR (api/_lib/qr.js), attached to the email as table-qr.png and
// shown inline. The booking code stays under it, small, for a phone call.
function qrBlock({ cid, code }) {
  const e = escapeHtml;
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:4px 0 18px;">
      <table role="presentation" cellpadding="0" cellspacing="0" style="border:1px solid ${LINE};border-radius:16px;"><tr><td align="center" style="padding:14px 14px 10px;">
        <img src="cid:${e(cid)}" width="190" height="190" alt="QR code for your table" style="display:block;width:190px;height:190px;border:0;">
        <div style="font:bold 14px/1.4 Arial,Helvetica,sans-serif;letter-spacing:.14em;color:${INK};margin-top:6px;">${e(code)}</div>
      </td></tr></table>
      <div style="font:13px/1.5 Arial,Helvetica,sans-serif;color:${MUTED};margin-top:8px;">At the door, the staff scan it with their phone.</div>
    </td></tr></table>`;
}

// r50: the event tickets — one QR per person (Sebastian, 2 Nov: "separate tickets with the possibility to share
// them"), each attached as its own picture (cid ticket-1, ticket-2…), with a link to share that one ticket.
function ticketBlocks(list) {
  const e = escapeHtml;
  return list.map((t) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:4px 0 18px;">
      <table role="presentation" cellpadding="0" cellspacing="0" style="border:1px solid ${LINE};border-radius:16px;"><tr><td align="center" style="padding:12px 14px 12px;">
        <div style="font:bold 11px/1.4 Arial,Helvetica,sans-serif;letter-spacing:.18em;text-transform:uppercase;color:${MUTED};margin-bottom:8px;">${e(t.label)}</div>
        <img src="cid:${e(t.cid)}" width="190" height="190" alt="${e(t.label)}: QR code" style="display:block;width:190px;height:190px;border:0;">
        <a href="${e(t.share)}" style="display:inline-block;margin-top:10px;padding:10px 18px;border:1px solid ${INK};border-radius:999px;font:bold 12px/1 Arial,Helvetica,sans-serif;letter-spacing:.08em;text-transform:uppercase;color:${INK};text-decoration:none;">Share this ticket</a>
      </td></tr></table>
    </td></tr></table>`).join('')
    + `<p style="margin:0 0 14px;text-align:center;font:13px/1.5 Arial,Helvetica,sans-serif;color:${MUTED};">Each ticket lets one person in, once. At the door, the staff scan it.</p>`;
}

export function ticketsEmail({ restaurant, timezone, event, order, tickets, link, siteHost }) {
  const e = escapeHtml;
  const first = greetingName(order.buyer_name);
  const day = new Intl.DateTimeFormat('en-US', { timeZone: timezone, weekday: 'long', month: 'long', day: 'numeric' }).format(new Date(event.starts_at));
  const t = (iso) => new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
  const hours = `${t(event.starts_at)} – ${t(event.ends_at)}`;
  const n = tickets.length;
  const money = (c) => '$' + (c / 100).toFixed(2).replace(/\.00$/, '');
  const rows = [['Event', e(event.name), true], ['Tickets', e(`${n} ${n === 1 ? 'ticket' : 'tickets'}`)]];
  if (event.areaName) rows.push(['Room', e(event.areaName)]);
  rows.push(['Paid', e(money(order.paid_cents || order.total_cents) + (event.tax_mode === 'included' ? ' (tax included)' : event.tax_mode === 'added' ? ' (with tax)' : ''))]);
  if (restaurant.address) rows.push(['Where', e(restaurant.address)]);
  if (event.adults_only) rows.push(['Age', '21 and over (bring an ID)']);
  const subject = `Your ${n === 1 ? 'ticket' : 'tickets'}: ${event.name}, ${day}`;
  const html = layout({
    preheader: `${n === 1 ? 'Your ticket' : `Your ${n} tickets`} for ${event.name} at ${restaurant.name}, ${day} at ${t(event.starts_at)}.`,
    restaurantName: restaurant.name,
    heading: n === 1 ? 'Your ticket' : 'Your tickets',
    intro: `${first ? e(first) + ', you' : 'You'}’re in! ${n === 1 ? 'Here is your ticket.' : `Here are your ${n} tickets: send each friend their own.`}`,
    when: { long: day, time: hours },
    tickets: tickets.map((x) => ({ cid: x.cid, label: `Ticket ${x.seq} of ${n}`, share: x.share })),
    rows,
    button: { lead: 'All your tickets, any time:', href: link, label: 'Open my tickets' },
    footer: `Sent by ${e(siteHost)} for ${e(restaurant.name)}. Paid with Square; for a refund, contact the restaurant.`,
  });
  const text = `${first ? first + ', you' : 'You'}'re in!\n\n${event.name}\n${day}, ${hours}\n${restaurant.address || ''}\n\n`
    + tickets.map((x) => `Ticket ${x.seq} of ${n}: ${x.share}`).join('\n') + `\n\nAll your tickets: ${link}\n`;
  return { subject, html, text };
}

function detailRows({ party, areaName, code, restaurant, withQr }) {
  const e = escapeHtml;
  const rows = [['People', e(party + (party === 1 ? ' person' : ' people'))]];
  if (areaName) rows.push(['Room', e(areaName)]);
  if (!withQr) rows.push(['Your code', e(code), true]);
  if (restaurant.address) rows.push(['Where', e(restaurant.address)]);
  if (restaurant.phone) {
    const tel = String(restaurant.phone).replace(/[^\d+]/g, '');
    rows.push(['Phone', `<a href="tel:${e(tel)}" style="color:${INK};">${e(restaurant.phone)}</a>`]);
  }
  return rows;
}

// If the link could not be saved, the email still goes out — it just asks the
// guest to call instead of offering a button that would not work.
function callToCancel(restaurant) {
  return restaurant.phone ? `Can't make it? Please call ${restaurant.phone} to cancel.` : 'Can\'t make it? Please call the restaurant to cancel.';
}

function textDetails({ when, party, areaName, code, restaurant, withQr }) {
  return [
    `${when.long} at ${when.time}`,
    `${party} ${party === 1 ? 'person' : 'people'}` + (areaName ? ` · ${areaName}` : ''),
    `Your code: ${code}` + (withQr ? ' (show the QR code in this email at the door)' : ''),
    restaurant.address ? `Where: ${restaurant.address}` : null,
    restaurant.phone ? `Phone: ${restaurant.phone}` : null,
  ].filter(Boolean).join('\n');
}

// qrCid: the table's QR is attached under this name (api/_lib/qr.js). Without
// it the email shows the code instead, exactly as before.
// r44: "Share the table" — Option A of the pictures Sebastian chose (29 Oct):
// one dark button, between the details and "Write to the restaurant".
function shareButton(href, withQr) {
  return {
    lead: withQr ? 'Coming with friends? Send them the table: the day, the time, the address and your QR code.'
                 : 'Coming with friends? Send them the table: the day, the time and the address.',
    label: 'Share the table',
    href,
  };
}
function shareLine(share) {
  // The address is the guest's own (the same link as Cancel and Write): it opens the picture to send, and says so.
  return share ? [`Coming with friends? Send them a picture of the table from here (this link is only for you): ${share}`, ''] : [];
}

// share: the address of the share screen (reservations#share=<the link>), or
// null — then the email is exactly as before r44.
export function confirmationEmail({ restaurant, timezone, at, party, areaName, code, guestName, graceMinutes, holdMinutes, link, talk, share, siteHost, qrCid }) {
  const when = whenIn(timezone, at);
  const first = greetingName(guestName);
  const late = graceMinutes
    ? `Running late? Please call us. After ${graceMinutes} minutes the table goes to the next guest.`
    : 'Running late? Please call us.';
  const subject = `Your table at ${restaurant.name} · ${when.short}, ${when.time}`;
  const html = layout({
    preheader: `${when.long} at ${when.time} · ${party} ${party === 1 ? 'person' : 'people'} · ${code}`,
    restaurantName: restaurant.name,
    heading: 'Your table is booked',
    intro: `${first ? escapeHtml(first) + ', we' : 'We'} look forward to seeing you. Show your ${qrCid ? 'QR code' : 'code'} when you arrive.`,
    when,
    qr: qrCid ? { cid: qrCid, code } : null,
    rows: detailRows({ party, areaName, code, restaurant, withQr: !!qrCid }),
    notice: `${escapeHtml(late)}<br>The calendar file is attached — open it to put the table in your phone.`
            + (link ? '' : `<br>${escapeHtml(callToCancel(restaurant))}`),
    share: share ? shareButton(share, !!qrCid) : null,
    write: talk ? { ...writeButton(restaurant), href: talk } : null,
    button: link ? { lead: 'Can\'t make it? Cancelling takes a minute and gives the table to somebody else.',
                     label: 'Cancel this table', href: link } : null,
    footer: `You booked this table on ${escapeHtml(siteHost)}. This address only sends emails about your bookings.`,
  });
  const text = [
    `${restaurant.name} — your table is booked.`, '',
    textDetails({ when, party, areaName, code, restaurant, withQr: !!qrCid }), '',
    late, '',
    ...shareLine(share),
    talk ? `A question, or something to tell us? Write to the restaurant: ${talk}` : null,
    talk ? '' : null,
    link ? `Can't make it? Cancel here: ${link}` : callToCancel(restaurant), '',
    `You booked this table on ${siteHost}.`,
  ].filter((line) => line !== null).join('\n');
  return {
    subject, html, text,
    attachments: [{
      filename: `table-${code}.ics`,
      content: Buffer.from(icsFor({ code, startIso: at, minutes: holdMinutes, restaurant, party, siteHost }), 'utf8').toString('base64'),
    }],
  };
}

export function reminderEmail({ restaurant, timezone, at, party, areaName, code, guestName, link, talk, share, siteHost, now, qrCid }) {
  const when = whenIn(timezone, at);
  const day = relativeDay(timezone, at, now);
  const first = greetingName(guestName);
  const subject = `${day}, ${when.time} · your table at ${restaurant.name}`;
  const html = layout({
    preheader: `${day} at ${when.time} · ${party} ${party === 1 ? 'person' : 'people'} · ${code}`,
    restaurantName: restaurant.name,
    heading: day === 'Today' ? 'See you today' : day === 'Tomorrow' ? 'See you tomorrow' : 'See you soon',
    intro: `${first ? escapeHtml(first) + ', a' : 'A'} reminder of your table. Show your ${qrCid ? 'QR code' : 'code'} when you arrive.`,
    when,
    qr: qrCid ? { cid: qrCid, code } : null,
    rows: detailRows({ party, areaName, code, restaurant, withQr: !!qrCid }),
    notice: link ? null : escapeHtml(callToCancel(restaurant)),
    share: share ? shareButton(share, !!qrCid) : null,
    write: talk ? { ...writeButton(restaurant), href: talk } : null,
    button: link ? { lead: 'Plans changed? Tell us now and somebody else can have the table.',
                     label: 'Cancel this table', href: link } : null,
    footer: `You booked this table on ${escapeHtml(siteHost)}. This address only sends emails about your bookings.`,
  });
  const text = [
    `${restaurant.name} — see you ${day.toLowerCase() === 'today' || day.toLowerCase() === 'tomorrow' ? day.toLowerCase() : 'soon'}.`, '',
    textDetails({ when, party, areaName, code, restaurant, withQr: !!qrCid }), '',
    ...shareLine(share),
    talk ? `A question, or something to tell us? Write to the restaurant: ${talk}` : null,
    talk ? '' : null,
    link ? `Plans changed? Cancel here: ${link}` : callToCancel(restaurant), '',
    `You booked this table on ${siteHost}.`,
  ].filter((line) => line !== null).join('\n');
  return { subject, html, text };
}

// "Write to the restaurant" (Sebastian, 8 Oct): instead of calling, the guest
// writes; the restaurant answers on the same page.
function writeButton(restaurant) {
  return {
    lead: `A question, or something to tell ${escapeHtml(restaurant.name)}? Write to them here instead of calling.`,
    label: 'Write to the restaurant',
  };
}

// The restaurant answered a guest who has no account (one email per
// conversation, at the first answer). The message itself is NOT in the email:
// the guest reads it, and answers, on the page the button opens.
// r42 (Sebastian, 22 Oct): opening = the restaurant started the conversation
// (the guest never wrote): "Ana from The Hungry Fork wrote to you about your
// table" — still once per conversation, still never the words.
export function answerEmail({ restaurant, timezone, at, staffName, guestName, link, siteHost, opening = false }) {
  const when = whenIn(timezone, at);
  const first = greetingName(guestName);
  const who = String(staffName || '').trim() || 'The team';
  const subject = opening
    ? `${who} from ${restaurant.name} wrote to you about your table`
    : `${who} from ${restaurant.name} answered your message`;
  const html = layout({
    preheader: `About your table on ${when.long} at ${when.time}`,
    restaurantName: restaurant.name,
    heading: opening ? 'A message about your table' : 'You have an answer',
    intro: opening
      ? `${first ? escapeHtml(first) + ', ' : ''}${escapeHtml(who)} from ${escapeHtml(restaurant.name)} wrote to you about your table.`
      : `${first ? escapeHtml(first) + ', ' : ''}${escapeHtml(who)} from ${escapeHtml(restaurant.name)} answered your message about your table.`,
    when,
    rows: [],
    write: opening
      ? { lead: 'Read the message, and answer if you need to:', label: 'Read the message', href: link }
      : { lead: 'Read the answer, and write back if you need to:', label: 'Read and answer', href: link },
    footer: opening
      ? `You booked a table at ${escapeHtml(restaurant.name)} on ${escapeHtml(siteHost)}. We send this email once per conversation. Replies to it are not read: please answer on the page the button opens.`
      : `You wrote to ${escapeHtml(restaurant.name)} about a table booked on ${escapeHtml(siteHost)}. We send this email once per conversation. Replies to it are not read: please answer on the page the button opens.`,
  });
  const text = [
    opening
      ? `${who} from ${restaurant.name} wrote to you about your table on ${when.long} at ${when.time}.`
      : `${who} from ${restaurant.name} answered your message about your table on ${when.long} at ${when.time}.`, '',
    `${opening ? 'Read the message' : 'Read and answer'}: ${link}`, '',
    `We send this email once per conversation. Replies to it are not read: please answer on the page above.`,
  ].join('\n');
  return { subject, html, text };
}

// r42 (Sebastian, 22 and 26 Oct): a guest sent a big-party request; this goes
// to the restaurant (its owners and managers and/or the addresses it chose in
// Settings). Only the first name, the people and the day: the guest's own
// words, phone and email stay on the manager page, where the request is
// answered — whatever a stranger types never lands in the restaurant's inbox.
export function partyRequestEmail({ restaurant, guestName, party, date, time, link, siteHost }) {
  const e = escapeHtml;
  const first = greetingName(guestName) || 'A guest';
  const p = String(date || '').split('-').map(Number);
  const d = new Date(Date.UTC(p[0], (p[1] || 1) - 1, p[2] || 1));
  const long = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' }).format(d);
  const short = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' }).format(d);
  const m = /^(\d{2}):(\d{2})/.exec(String(time || ''));
  const clock = m ? `${Number(m[1]) % 12 || 12}:${m[2]} ${Number(m[1]) < 12 ? 'AM' : 'PM'}` : 'Any time';
  const subject = `New request: ${party} people on ${short}`;
  const html = layout({
    preheader: `${first} asked for a table for ${party} people on ${long}`,
    restaurantName: restaurant.name,
    heading: 'New big-party request',
    intro: `${e(first)} asked ${e(restaurant.name)} for a table for <b>${e(String(party))} people</b>.`,
    when: { long, time: clock },
    rows: [['People', e(party + ' people')], ['Name', e(first)]],
    write: { lead: 'Read the request and answer the guest on the manager page:', label: 'Open the request', href: link },
    footer: `${e(restaurant.name)} sends new big-party requests from ${e(siteHost)} to this address. A manager can change who gets them on the manager page: Settings (the button beside the tabs) → Emails about big parties. Replies to this email are not read.`,
  });
  const text = [
    `${first} asked ${restaurant.name} for a table for ${party} people on ${long} (${clock}).`, '',
    `Open the request: ${link}`, '',
    `A manager can change who gets these emails on the manager page: Settings (the button beside the tabs) → Emails about big parties.`,
  ].join('\n');
  return { subject, html, text };
}

// r30: the restaurant wrote about a big-party request and the guest has no
// account (one email per request, the first time). As with answerEmail, the
// message itself is NOT in the email: the guest reads it in My Reservations
// after logging in with the phone number they gave (or creating an account
// with it, which takes a minute and costs nothing).
export function requestMessageEmail({ restaurant, staffName, guestName, day, time, party, phoneShown, link, siteHost }) {
  const first = greetingName(guestName);
  const who = String(staffName || '').trim() || 'The team';
  const subject = `${who} from ${restaurant.name} wrote to you about your request`;
  const when = { long: day, time: time || (party + ' people') };
  const html = layout({
    preheader: `About your request for ${party} people on ${day}`,
    restaurantName: restaurant.name,
    heading: 'A message about your request',
    intro: `${first ? escapeHtml(first) + ', ' : ''}${escapeHtml(who)} from ${escapeHtml(restaurant.name)} wrote to you about your request for ${escapeHtml(String(party))} people.`,
    when,
    rows: [],
    write: {
      lead: `To read it and answer, open My Reservations and log in with the phone number you gave${phoneShown ? ' (' + escapeHtml(phoneShown) + ')' : ''}. No account yet? Create one with that same number: the conversation is waiting there.`,
      label: 'Read the message', href: link,
    },
    footer: `You asked ${escapeHtml(restaurant.name)} for a big table on ${escapeHtml(siteHost)}. We send this email once per request. Replies to it are not read: please answer on the page the button opens${restaurant.phone ? ', or call ' + escapeHtml(restaurant.phone) : ''}.`,
  });
  const text = [
    `${who} from ${restaurant.name} wrote to you about your request for ${party} people on ${day}.`, '',
    `To read it and answer, open ${link} and log in with the phone number you gave${phoneShown ? ' (' + phoneShown + ')' : ''}.`,
    'No account yet? Create one with that same number: the conversation is waiting there.', '',
    'We send this email once per request. Replies to it are not read.',
  ].join('\n');
  return { subject, html, text };
}

// r30: the 6-digit code that proves a new email address in My information is
// the guest's own. Nothing else is in it.
export function emailCodeEmail({ restaurant, code, guestName, siteHost }) {
  const e = escapeHtml;
  const first = greetingName(guestName);
  const subject = `${code} is your code for ${restaurant.name}`;
  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light only"><title>${e(subject)}</title></head>
<body style="margin:0;padding:0;background:${PAPER};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${PAPER};"><tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border:1px solid ${LINE};border-radius:14px;overflow:hidden;">
  <tr><td style="background:${HEAD};padding:18px 24px;text-align:center;font:600 22px/1.2 Georgia,'Times New Roman',serif;color:#FCF9F4;">${e(restaurant.name)}</td></tr>
  <tr><td style="padding:26px 24px 28px;font:15px/1.5 Arial,Helvetica,sans-serif;color:${INK};">
    <p style="margin:0 0 14px;">${first ? e(first) + ', this' : 'This'} is the code to confirm your email in My information:</p>
    <p style="margin:0 0 14px;font:bold 34px/1.2 Arial,Helvetica,sans-serif;letter-spacing:.32em;color:${INK};">${e(code)}</p>
    <p style="margin:0;color:${MUTED};font-size:13px;">It works for 10 minutes. If you did not ask for it, you can ignore this email: nothing changes.</p>
  </td></tr>
</table>
<p style="max-width:480px;margin:14px auto 0;font:12px/1.5 Arial,Helvetica,sans-serif;color:${MUTED};text-align:center;">Sent by ${e(siteHost)}.</p>
</td></tr></table></body></html>`;
  const text = `${first ? first + ', this' : 'This'} is the code to confirm your email in My information: ${code}\n\nIt works for 10 minutes. If you did not ask for it, you can ignore this email.`;
  return { subject, html, text };
}

export function hostOf(settings) {
  try { return new URL(siteUrlOf(settings)).host; }
  catch { return new URL(siteUrlOf(null, settings && settings.restaurant_id)).host; }
}
