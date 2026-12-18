import { nanoid } from "nanoid";
import { db, getSetting, setSetting } from "./db.js";
import { BLOCKING_STATUSES, getEventStart, venueToday, depositKept } from "./constants.js";
import { spaceBufferHours, spaceRules } from "./spaces.js";
import { getClosureIntervals } from "./closures.js";
import { emailOwnerPendingRequests } from "./email.js";

/**
 * Booking pricing + availability helpers.
 * Double-booking prevention lives here (section 4 of the brief).
 */

/** Compute total = rate * hours * sessions + deposit. */
export function computeTotal({ rate, hours, sessions = 1, deposit }) {
  const r = Number(rate) || 0;
  const h = Number(hours) || 0;
  const s = Number(sessions) || 1;
  const d = Number(deposit) || 0;
  return Math.round((r * h * s + d) * 100) / 100;
}

/** Convert "HH:MM" to a fractional hour number (e.g. "13:30" -> 13.5). */
function toHour(hhmm) {
  const [h, m] = hhmm.split(":").map(Number);
  return h + (m || 0) / 60;
}

/**
 * The earliest bookable start (as a fractional hour-of-day) for `date`
 * (YYYY-MM-DD), in America/Denver. Combines two rules: can't book the past, and
 * the configurable `min_lead_hours` advance notice. The cutoff = now + lead.
 *   - returns null  → `date` is far enough out; no time-of-day restriction.
 *   - returns 24    → the whole day is too soon; nothing on it is bookable.
 *   - returns H.MM  → the cutoff lands within `date`; starts before H are blocked.
 * Server runs in UTC, so we compare against Denver wall-clock time.
 */
function earliestBookableHour(date) {
  const leadHours = Number(getSetting("min_lead_hours", "0")) || 0;
  const cutoff = new Date(Date.now() + leadHours * 3600 * 1000);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Denver",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(cutoff);
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  const cutoffDate = `${p.year}-${p.month}-${p.day}`;
  if (date > cutoffDate) return null; // far enough out
  if (date < cutoffDate) return 24; // entire day already too soon
  const hour = Number(p.hour) % 24; // some platforms emit "24" at midnight
  return hour + Number(p.minute) / 60;
}

/**
 * True if a start at `startTime` on `date` is too soon to book — either already
 * passed, or inside the configured advance-notice window.
 */
export function isStartTooSoon(date, startTime) {
  const earliest = earliestBookableHour(date);
  return earliest != null && toHour(startTime) < earliest;
}

/**
 * Return the occupied intervals [startHour, endHour) for a space on a date,
 * including the cleanup buffer applied after each booking. Used to disable
 * already-taken start times in the client booking flow.
 *
 * The buffer is the space's own (see lib/spaces.js) — correct by construction,
 * since only bookings in the same space are queried here.
 */
export function getOccupiedIntervals(space, date, excludeId = null) {
  const placeholders = BLOCKING_STATUSES.map(() => "?").join(",");
  // `(? IS NULL OR id != ?)` keeps the SQL string constant so better-sqlite3's
  // statement cache still applies and the parameter count never varies.
  const rows = db
    .prepare(
      `SELECT start_time, hours FROM bookings
       WHERE space = ? AND date = ? AND status IN (${placeholders})
         AND (? IS NULL OR id != ?)`
    )
    .all(space, date, ...BLOCKING_STATUSES, excludeId ?? null, excludeId ?? null);

  const bufferHours = spaceBufferHours(space);

  return rows.map((r) => {
    const start = toHour(r.start_time);
    const end = start + Number(r.hours) + bufferHours;
    return { start, end };
  });
}

/**
 * All intervals that block a new booking: buffered existing bookings PLUS owner
 * closures (hard blocks, no buffer). Used by every server-side availability check.
 */
export function getBlockedIntervals(space, date, excludeId = null) {
  return [...getOccupiedIntervals(space, date, excludeId), ...getClosureIntervals(space, date)];
}

/**
 * Given a space/date, return which start times (open..close) are available for
 * a booking of `hours` length, at 30-minute increments. Returns an array of
 * { time: "HH:MM", available: boolean }.
 */
export function getAvailableStartTimes(space, date, hours = 2, excludeId = null) {
  const openHour = Number(getSetting("open_hour", "8"));
  const closeHour = Number(getSetting("close_hour", "23"));
  const occupied = getBlockedIntervals(space, date, excludeId);
  const duration = Number(hours) || 2;
  const earliest = earliestBookableHour(date); // past + advance-notice cutoff

  const slots = [];
  // Step by 0.5h. Use a small epsilon so floating-point sums don't drop the
  // last legitimate slot (e.g. 21 + 2 <= 23).
  for (let h = openHour; h + duration <= closeHour + 1e-9; h += 0.5) {
    const slotStart = h;
    const slotEnd = h + duration;
    // A slot is available if it overlaps no occupied interval and isn't too soon
    // (already passed, or inside the advance-notice window).
    const conflict = occupied.some(
      (iv) => slotStart < iv.end && slotEnd > iv.start
    );
    const past = earliest != null && slotStart < earliest;
    const hh = Math.floor(h);
    const mm = h - hh >= 0.5 ? "30" : "00";
    const time = `${String(hh).padStart(2, "0")}:${mm}`;
    slots.push({ time, available: !conflict && !past });
  }
  return slots;
}

/**
 * Lightweight day summary for the booking calendar dots: how many start times
 * are open for a `hours`-long booking on a given date. Returns { open, total }.
 */
export function getDayAvailability(space, date, hours = 2, excludeId = null) {
  const slots = getAvailableStartTimes(space, date, hours, excludeId);
  const open = slots.filter((s) => s.available).length;
  return { open, total: slots.length };
}

/**
 * Raw blocking bookings for a space/date as fractional-hour intervals
 * [{ start, end }] (no buffer applied — the client adds the cleanup buffer for
 * the smart start-time + duration picker).
 */
export function getDayBookings(space, date, excludeId = null) {
  const placeholders = BLOCKING_STATUSES.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT start_time, hours FROM bookings
       WHERE space = ? AND date = ? AND status IN (${placeholders})
         AND (? IS NULL OR id != ?)`
    )
    .all(space, date, ...BLOCKING_STATUSES, excludeId ?? null, excludeId ?? null);
  return rows.map((r) => {
    const start = toHour(r.start_time);
    return { start, end: start + Number(r.hours) };
  });
}

/**
 * Per-30-minute freeness for a whole day, used by the range time-picker. Returns
 * an array covering open_hour..close_hour in 30-min steps; each item is the
 * block STARTING at `time`, with `free` = it doesn't overlap a booked interval
 * (incl. the cleanup buffer). The final item is the close time (a valid END
 * only, `free` false) so the picker can offer "until close".
 */
export function getDayFreeSlots(space, date, excludeId = null) {
  const openHour = Number(getSetting("open_hour", "8"));
  const closeHour = Number(getSetting("close_hour", "23"));
  const occupied = getBlockedIntervals(space, date, excludeId);
  const earliest = earliestBookableHour(date);
  const slots = [];
  for (let h = openHour; h <= closeHour + 1e-9; h += 0.5) {
    const hh = Math.floor(h);
    const mm = h - hh >= 0.5 ? "30" : "00";
    const time = `${String(hh).padStart(2, "0")}:${mm}`;
    if (h >= closeHour - 1e-9) {
      slots.push({ time, free: false, isEnd: true });
      break;
    }
    // Free if this 30-min block overlaps no occupied interval and isn't too soon.
    const past = earliest != null && h < earliest;
    const free = !past && !occupied.some((iv) => h < iv.end && h + 0.5 > iv.start);
    slots.push({ time, free });
  }
  return slots;
}

/**
 * Authoritative check used at submit time to prevent a race / double-book.
 * Returns true if the requested slot is free.
 */
export function isSlotAvailable(space, date, startTime, hours, excludeId = null) {
  if (isStartTooSoon(date, startTime)) return false; // passed, or inside advance window
  const occupied = getBlockedIntervals(space, date, excludeId);
  const start = toHour(startTime);
  const end = start + (Number(hours) || 0);
  return !occupied.some((iv) => start < iv.end && end > iv.start);
}

// ---------------------------------------------------------------------------
// Rescheduling: tokens, eligibility, conflict check, and the row mutation.
// The async orchestration (emails, activity log, events-row sync) lives in
// lib/reschedule.js so this module stays free of a catalog/email import cycle.
// ---------------------------------------------------------------------------

/** Statuses whose date may be moved. Mirrors the admin menu's "live" set. */
export const RESCHEDULABLE_STATUSES = ["held", "reserved", "confirmed"];

/**
 * The private token behind a client's "change my date" link, minted on demand.
 * Mirrors ensureDirectoryToken / ensureExhibitorToken.
 */
export function ensureRescheduleToken(id) {
  const b = getBooking(id);
  if (!b) return null;
  if (b.reschedule_token) return b.reschedule_token;
  const token = nanoid(24);
  db.prepare("UPDATE bookings SET reschedule_token = ? WHERE id = ?").run(token, id);
  return token;
}

export function getBookingByRescheduleToken(token) {
  if (!token) return null;
  return db.prepare("SELECT * FROM bookings WHERE reschedule_token = ?").get(token);
}

/** How many days of notice a client needs to move their own booking. */
export function rescheduleNoticeDays() {
  const n = Number(getSetting("reschedule_notice_days", "14"));
  return Number.isFinite(n) && n >= 0 ? n : 14;
}

/** Whole days from today (venue-local) until `date`. Negative = in the past. */
export function daysUntil(date, now = new Date()) {
  const today = venueToday(now);
  return Math.round((Date.parse(`${date}T00:00:00`) - Date.parse(`${today}T00:00:00`)) / 86400000);
}

/**
 * Whether this booking may be moved at all, and what the caller should be told.
 * `source: "client"` enforces the notice window as a hard gate; "admin" only
 * reports it as a warning the caller may override.
 *
 * Returns { ok, code?, error?, warnings[], noticeDays, daysOut }.
 */
export function canReschedule(booking, { source = "admin", now = new Date() } = {}) {
  const warnings = [];
  const noticeDays = rescheduleNoticeDays();
  if (!booking) return { ok: false, code: "not_found", error: "Booking not found.", warnings, noticeDays };
  if (booking.archived) {
    return { ok: false, code: "archived", error: "This booking is archived.", warnings, noticeDays };
  }
  if (!RESCHEDULABLE_STATUSES.includes(booking.status)) {
    return {
      ok: false,
      code: "bad_status",
      error:
        booking.status === "pending"
          ? "This request hasn't been approved yet, so there's no reserved date to move."
          : `A ${booking.status} booking can't be moved.`,
      warnings,
      noticeDays,
    };
  }

  const daysOut = daysUntil(booking.date, now);
  if (daysOut < 0) {
    return { ok: false, code: "past", error: "This booking has already happened.", warnings, noticeDays, daysOut };
  }
  if (daysOut < noticeDays) {
    if (source === "client") {
      return {
        ok: false,
        code: "too_close",
        error: `Changes need at least ${noticeDays} days' notice.`,
        warnings,
        noticeDays,
        daysOut,
      };
    }
    warnings.push("too_close");
  }

  if (source === "client") {
    const cap = Number(getSetting("reschedule_max_client_moves", "2")) || 2;
    if ((Number(booking.reschedule_count) || 0) >= cap) {
      return {
        ok: false,
        code: "too_many_moves",
        error: "This booking has already been moved a couple of times — let's sort the next change together.",
        warnings,
        noticeDays,
        daysOut,
      };
    }
  }

  return { ok: true, warnings, noticeDays, daysOut };
}

/**
 * Can `booking` move to date/startTime? Self-excluding, so "same day, two hours
 * earlier" works — the booking's own slot is invisible to the check.
 *
 * Deliberately NOT reusing findRestoreConflict: its status list is hardcoded to
 * ['held','confirmed'] (missing `reserved`, i.e. every recurring-series date)
 * and it ignores closures entirely.
 *
 * Returns null when clear, else { code, conflict? }.
 */
export function findRescheduleConflict(booking, date, startTime) {
  const hours = Number(booking.hours) || 0;
  if (isStartTooSoon(date, startTime)) return { code: "too_soon" };

  const start = toHour(startTime);
  const end = start + hours;

  const openHour = Number(getSetting("open_hour", "8"));
  const closeHour = Number(getSetting("close_hour", "23"));
  if (start < openHour || end > closeHour + 1e-9) return { code: "outside_hours" };

  if (getClosureIntervals(booking.space, date).some((iv) => start < iv.end && end > iv.start)) {
    return { code: "closed" };
  }

  const occupied = getOccupiedIntervals(booking.space, date, booking.id);
  if (!occupied.some((iv) => start < iv.end && end > iv.start)) return null;

  // Name the culprit so the admin error can say who it clashes with.
  const buffer = spaceBufferHours(booking.space);
  const placeholders = BLOCKING_STATUSES.map(() => "?").join(",");
  const others = db
    .prepare(
      `SELECT * FROM bookings
        WHERE space = ? AND date = ? AND id != ? AND status IN (${placeholders})`
    )
    .all(booking.space, date, booking.id, ...BLOCKING_STATUSES);
  const conflict = others.find((o) => {
    const oStart = toHour(o.start_time);
    const oEnd = oStart + Number(o.hours) + buffer;
    return start < oEnd && end > oStart - buffer;
  });
  return { code: "taken", conflict: conflict || null };
}

/** Recompute a series' end date across every row (it gates deposit release). */
export function recomputeSeriesEndDate(seriesId) {
  db.prepare(
    `UPDATE bookings SET series_end_date = (SELECT MAX(date) FROM bookings WHERE series_id = ?)
      WHERE series_id = ?`
  ).run(seriesId, seriesId);
}

/**
 * Move a booking's date/start time. Synchronous and row-only — the caller
 * (lib/reschedule.js) handles validation, the events row, emails and logging.
 *
 * Re-checks the conflict INSIDE the transaction: that's the point of the
 * immediate lock, closing the gap between two admins (or an admin and a client
 * link) aiming at the same slot.
 */
export function applyBookingMove(id, { date, start_time, hours = null }) {
  const move = db.transaction((bookingId, toDate, toStart, toHours) => {
    const b = db.prepare("SELECT * FROM bookings WHERE id = ?").get(bookingId);
    if (!b) return { ok: false, code: "not_found" };

    // A new length (more or less time) is checked as the booking it becomes.
    const lengthChanges = toHours != null && Number(toHours) !== Number(b.hours);
    const conflict = findRescheduleConflict(lengthChanges ? { ...b, hours: Number(toHours) } : b, toDate, toStart);
    if (conflict) return { ok: false, ...conflict };

    db.prepare(
      `UPDATE bookings
          SET date = ?, start_time = ?,
              rescheduled_at = datetime('now'),
              reschedule_count = reschedule_count + 1
        WHERE id = ?`
    ).run(toDate, toStart, bookingId);
    if (lengthChanges) {
      const h = Number(toHours);
      db.prepare("UPDATE bookings SET hours = ?, total = ? WHERE id = ?").run(
        h,
        computeTotal({ rate: b.rate, hours: h, sessions: b.sessions, deposit: b.deposit }),
        bookingId
      );
    }

    // A held booking only survived this long because the expiry sweep hadn't
    // run yet. releaseExpiredHolds() fires on EVERY /admin/bookings load and
    // sweeps on (payment window lapsed OR event date passed) — so without this
    // re-arm the move would succeed and then silently undo itself.
    let rearmed = false;
    if (b.status === "held" && !b.keep_on_calendar && b.hold_expires_at) {
      if (new Date(b.hold_expires_at).getTime() < Date.now()) {
        const days = Number(getSetting("payment_window_days", "3")) || 3;
        const until = new Date(Date.now() + days * 86400000).toISOString();
        db.prepare(
          "UPDATE bookings SET hold_expires_at = ?, payment_reminder_last_sent = ? WHERE id = ?"
        ).run(until, venueToday(), bookingId);
        rearmed = true;
      }
    }

    if (b.series_id) recomputeSeriesEndDate(b.series_id);

    return {
      ok: true,
      rearmed,
      before: { date: b.date, start_time: b.start_time, hours: Number(b.hours), total: Number(b.total) },
      booking: db.prepare("SELECT * FROM bookings WHERE id = ?").get(bookingId),
    };
  });
  const result = move.immediate(id, date, start_time, hours);
  if (result?.ok) scheduleInvoiceSweep(); // the new slot may block a stale bill
  return result;
}

/** Insert a new pending booking request. Returns the new row id. */
export function createBookingRequest(data) {
  const { rate, deposit, depositKept } = spaceRules(data.space);
  const total = computeTotal({
    rate,
    hours: data.hours,
    sessions: 1,
    deposit,
  });

  const stmt = db.prepare(`
    INSERT INTO bookings (
      space, date, start_time, hours, status,
      client_name, client_email, client_phone,
      event_title, event_type, guests, alcohol, notes,
      is_recurring, recurring_schedule, is_public_event,
      rate, sessions, deposit, total, deposit_kept
    ) VALUES (
      @space, @date, @start_time, @hours, 'pending',
      @client_name, @client_email, @client_phone,
      @event_title, @event_type, @guests, @alcohol, @notes,
      @is_recurring, @recurring_schedule, @is_public_event,
      @rate, 1, @deposit, @total, @deposit_kept
    )
  `);

  const info = stmt.run({
    space: data.space,
    date: data.date,
    start_time: data.start_time,
    hours: Number(data.hours),
    client_name: data.client_name,
    client_email: data.client_email,
    client_phone: data.client_phone,
    event_title: data.event_title ?? null,
    event_type: data.event_type ?? null,
    guests: data.guests ?? null,
    alcohol: data.alcohol ? 1 : 0,
    notes: data.notes ?? null,
    is_recurring: data.is_recurring ? 1 : 0,
    recurring_schedule: data.recurring_schedule ?? null,
    is_public_event: data.is_public_event ? 1 : 0,
    rate,
    deposit,
    total,
    deposit_kept: depositKept,
  });
  return info.lastInsertRowid;
}

/**
 * Create a recurring booking series: N linked `pending` rows sharing
 * `series_id` (= the first row's id). `dates` is an ordered array of
 * { date, start_time, hours, session_title? } occurrences. ONE deposit lives on the first row
 * (the holder); the other rows carry deposit = 0 because the deposit is billed
 * once via its own invoice, keeping each date's rental cleanly refundable.
 * Returns { seriesId, ids }.
 */
export function createBookingSeries(data, dates) {
  if (!Array.isArray(dates) || dates.length === 0) {
    throw new Error("createBookingSeries requires at least one date");
  }
  const { rate, deposit, depositKept } = spaceRules(data.space);
  const seriesTotal = dates.length;
  const endDate = dates.reduce((max, d) => (d.date > max ? d.date : max), dates[0].date);

  const insert = db.prepare(`
    INSERT INTO bookings (
      space, date, start_time, hours, status,
      client_name, client_email, client_phone,
      event_title, session_title, event_type, guests, alcohol, notes,
      is_recurring, recurring_schedule, is_public_event,
      rate, sessions, deposit, total,
      series_id, series_index, series_total, is_deposit_holder, series_end_date, deposit_kept
    ) VALUES (
      @space, @date, @start_time, @hours, 'pending',
      @client_name, @client_email, @client_phone,
      @event_title, @session_title, @event_type, @guests, @alcohol, @notes,
      1, @recurring_schedule, @is_public_event,
      @rate, 1, @deposit, @total,
      @series_id, @series_index, @series_total, @is_deposit_holder, @series_end_date, @deposit_kept
    )
  `);

  const tx = db.transaction(() => {
    const ids = [];
    let seriesId = null;
    dates.forEach((occ, i) => {
      const isHolder = i === 0;
      const rowDeposit = isHolder ? deposit : 0;
      const rowTotal = computeTotal({ rate, hours: occ.hours, sessions: 1, deposit: rowDeposit });
      const info = insert.run({
        space: data.space,
        date: occ.date,
        start_time: occ.start_time,
        hours: Number(occ.hours),
        client_name: data.client_name,
        client_email: data.client_email,
        client_phone: data.client_phone,
        event_title: data.event_title ?? null,
        // Per-occurrence, unlike everything else here — the client may have
        // given each session its own name.
        session_title: occ.session_title ?? null,
        event_type: data.event_type ?? null,
        guests: data.guests ?? null,
        alcohol: data.alcohol ? 1 : 0,
        notes: data.notes ?? null,
        recurring_schedule: data.recurring_schedule ?? null,
        is_public_event: data.is_public_event ? 1 : 0,
        rate,
        deposit: rowDeposit,
        total: rowTotal,
        series_id: seriesId, // null on the first insert; patched once we know the id
        series_index: i + 1,
        series_total: seriesTotal,
        is_deposit_holder: isHolder ? 1 : 0,
        series_end_date: endDate,
        deposit_kept: isHolder ? depositKept : 0,
      });
      const id = info.lastInsertRowid;
      ids.push(id);
      if (seriesId === null) {
        seriesId = id;
        db.prepare("UPDATE bookings SET series_id = ? WHERE id = ?").run(seriesId, id);
      }
    });
    return { seriesId, ids };
  });

  return tx();
}

/** All rows in a series, ordered by their position (earliest first). */
export function getSeries(seriesId) {
  if (!seriesId) return [];
  return db
    .prepare("SELECT * FROM bookings WHERE series_id = ? ORDER BY series_index ASC, date ASC")
    .all(seriesId);
}

/**
 * Place a single series date on the calendar as 'reserved' — it blocks the slot
 * but has NO hold_expires_at, so the hold-expiry sweep never releases it.
 * Payment is tracked per date via its own invoice. Optionally apply final
 * pricing first (deposit should be 0 for non-holder dates).
 */
export function reserveSeriesDate(id, pricing) {
  if (pricing) updateBookingPricing(id, pricing);
  db.prepare(
    "UPDATE bookings SET status = 'reserved', payment_status = 'unpaid', hold_expires_at = NULL WHERE id = ?"
  ).run(id);
  scheduleInvoiceSweep();
  return getBooking(id);
}

/**
 * Approve a whole series: apply owner pricing across every date (deposit on the
 * holder only, 0 on the rest) and place each on the calendar as 'reserved'.
 * Returns the updated rows. Invoice creation is layered on by the caller.
 */
export function reserveSeries(seriesId, pricing) {
  for (const r of getSeries(seriesId)) {
    const p = pricing
      ? {
          rate: pricing.rate,
          hours: pricing.hours ?? r.hours,
          sessions: 1,
          deposit: r.is_deposit_holder ? pricing.deposit : 0,
        }
      : null;
    reserveSeriesDate(r.id, p);
  }
  return getSeries(seriesId);
}

/** Deny every date in a series and release any holds. */
export function denySeries(seriesId) {
  db.prepare(
    "UPDATE bookings SET status = 'denied', hold_expires_at = NULL WHERE series_id = ?"
  ).run(seriesId);
  scheduleInvoiceSweep();
  return getSeries(seriesId);
}

/** Store the standalone deposit invoice id + link on the series holder row. */
export function setDepositInvoiceInfo(id, { invoiceId, paymentLink }) {
  db.prepare(
    "UPDATE bookings SET deposit_invoice_id = ?, deposit_payment_link = ?, deposit_payment_status = 'unpaid' WHERE id = ?"
  ).run(invoiceId ?? null, paymentLink ?? null, id);
  return getBooking(id);
}

/** Find the series holder by its deposit invoice id (for the Square webhook). */
export function getBookingByDepositInvoice(invoiceId) {
  return db
    .prepare("SELECT * FROM bookings WHERE deposit_invoice_id = ?")
    .get(invoiceId);
}

/** Mark a series' deposit invoice paid. */
export function markDepositPaid(id) {
  db.prepare(
    "UPDATE bookings SET deposit_payment_status = 'paid' WHERE id = ?"
  ).run(id);
  return getBooking(id);
}

/** Record that a series' deposit was refunded (used on whole-series cancel). */
export function setSeriesDepositRefunded(id, amount) {
  db.prepare(
    `UPDATE bookings
       SET deposit_status = 'refunded',
           deposit_refunded = ?,
           deposit_payment_status = CASE WHEN deposit_payment_status = 'paid' THEN 'refunded' ELSE deposit_payment_status END
     WHERE id = ?`
  ).run(Number(amount) || 0, id);
  return getBooking(id);
}

/**
 * Reserved series dates that still need a rental invoice and fall within the
 * lead window (date ≤ today + leadDays). Drives the series-invoices cron; the
 * first date is already invoiced at approval, so it has an id and is skipped.
 */
export function listSeriesDatesToInvoice(now = new Date(), leadDays = 5) {
  const today = now.toISOString().slice(0, 10);
  const cutoff = new Date(now.getTime() + leadDays * 86400000).toISOString().slice(0, 10);
  return db
    .prepare(
      `SELECT * FROM bookings
        WHERE series_id IS NOT NULL
          AND status = 'reserved'
          AND (square_invoice_id IS NULL OR square_invoice_id = '')
          AND date >= ?
          AND date <= ?
        ORDER BY date ASC`
    )
    .all(today, cutoff);
}

export function getBooking(id) {
  return db.prepare("SELECT * FROM bookings WHERE id = ?").get(id);
}

export function getBookingByInvoice(invoiceId) {
  return db
    .prepare("SELECT * FROM bookings WHERE square_invoice_id = ?")
    .get(invoiceId);
}

/**
 * List bookings. Omit `status` (or pass "all") to return every booking,
 * including denied/cancelled — used by the admin All Requests / history view.
 *   sort  "date_asc" (default) | "date_desc" | "created_asc" | "created_desc"
 *   q     search over client name/email
 *   from  / to  inclusive YYYY-MM-DD event-date bounds
 */
export function listBookings({
  status,
  space,
  sort = "date_asc",
  q,
  from,
  to,
  archived = false,
} = {}) {
  let sql = "SELECT * FROM bookings";
  const where = [];
  const params = [];
  // archived: false → hide archived (the default everywhere); true → ONLY
  // archived (the "Archived" filter); null → both, for counts and exports.
  if (archived === true) {
    where.push("archived = 1");
  } else if (archived === false) {
    where.push("archived = 0");
  }
  // A single status, or an array of them (the admin's "Active" filter passes
  // several at once). An empty array would match nothing, so it's ignored.
  if (Array.isArray(status)) {
    if (status.length) {
      where.push(`status IN (${status.map(() => "?").join(",")})`);
      params.push(...status);
    }
  } else if (status && status !== "all") {
    where.push("status = ?");
    params.push(status);
  }
  if (space) {
    where.push("space = ?");
    params.push(space);
  }
  if (q && q.trim()) {
    where.push("(client_name LIKE ? OR client_email LIKE ?)");
    const like = `%${q.trim()}%`;
    params.push(like, like);
  }
  if (from) {
    where.push("date >= ?");
    params.push(from);
  }
  if (to) {
    where.push("date <= ?");
    params.push(to);
  }
  if (where.length) sql += " WHERE " + where.join(" AND ");
  if (sort === "created_asc" || sort === "created_desc") {
    const cdir = sort === "created_asc" ? "ASC" : "DESC";
    sql += ` ORDER BY created_at ${cdir}, id ${cdir}`;
  } else {
    const dir = sort === "date_desc" ? "DESC" : "ASC";
    sql += ` ORDER BY date ${dir}, start_time ${dir}`;
  }
  return db.prepare(sql).all(...params);
}

/**
 * Every booking made under one email address — the client portal's whole data
 * set, and the only query it runs.
 *
 * Archived rows are excluded: archiving is the owner's "hide this from my list",
 * and the client has even less reason to see it. Emails are folded to lowercase
 * because nothing normalizes client_email on the way in (see lib/portal.js).
 */
export function listBookingsForClient(email) {
  const clean = String(email ?? "").trim().toLowerCase();
  if (!clean) return [];
  return db
    .prepare(
      `SELECT b.*,
              (SELECT SUM(amount) FROM booking_charges c WHERE c.booking_id = b.id AND c.kind = 'charge' AND c.status = 'sent') AS extra_due,
              (SELECT payment_link FROM booking_charges c WHERE c.booking_id = b.id AND c.kind = 'charge' AND c.status = 'sent' ORDER BY id DESC LIMIT 1) AS extra_link
         FROM bookings b
        WHERE lower(trim(b.client_email)) = ?
          AND b.archived = 0
        ORDER BY b.date ASC, b.start_time ASC`
    )
    .all(clean);
}

// A booking the client can still act on vs. one that's done vs. one that isn't
// happening. 'pending' is live here (it's a request they're waiting to hear
// about) even though it holds no slot, which is why this isn't BLOCKING_STATUSES.
const PORTAL_LIVE_STATUSES = ["pending", "held", "reserved", "confirmed"];
const PORTAL_DEAD_STATUSES = ["cancelled", "denied", "expired"];

/**
 * What this booking still owes.
 *
 * ⚠️ `total` alone can't answer this for a recurring series' holder. A series
 * is billed as TWO separate invoices — the session rentals roll out one per
 * date (payment_status), while the single cleaning deposit is invoiced on its
 * own at approval (deposit_payment_status) — yet the holder's `total` is
 * rental + deposit. Reading `total` there would call the whole thing unpaid
 * while the deposit sits paid, or vice versa. Single bookings really are one
 * invoice for the lot, so `total` is right for them.
 */
export function amountOutstanding(booking) {
  if (!booking) return 0;
  if (!PORTAL_LIVE_STATUSES.includes(booking.status)) return 0;
  // A pending request is a request: not approved, not priced, not invoiced. Its
  // `total` is only the estimate the booking form produced, so counting it as
  // money owed would bill someone for a date we haven't agreed to yet.
  if (booking.status === "pending") return 0;
  const settled = (s) => s === "paid" || s === "refunded";

  if (booking.series_id && booking.is_deposit_holder) {
    const rental = settled(booking.payment_status) ? 0 : rentalAmount(booking);
    const dep = settled(booking.deposit_payment_status) ? 0 : Number(booking.deposit) || 0;
    return Math.round((rental + dep) * 100) / 100;
  }
  // Extra time added after paying is billed on its own invoice.
  const extra = settled(booking.payment_status) ? unpaidChargesTotal(booking.id) : 0;
  return Math.round(((settled(booking.payment_status) ? 0 : Number(booking.total) || 0) + extra) * 100) / 100;
}

/** What's still owed on a booking's extra-time invoices (lib/booking-charges.js). */
export function unpaidChargesTotal(bookingId) {
  return (
    db
      .prepare("SELECT COALESCE(SUM(amount), 0) AS n FROM booking_charges WHERE booking_id = ? AND kind = 'charge' AND status = 'sent'")
      .get(bookingId)?.n || 0
  );
}

/**
 * Shape one client's bookings for their portal.
 *
 * A recurring series is collapsed into ONE entry with its sessions inside —
 * otherwise a 12-week course reads as twelve unrelated bookings, which is
 * precisely the confusion this page exists to fix (each session is invoiced
 * separately on a rolling basis, so they really do each have their own
 * paid/unpaid state).
 *
 * Returns { upcoming, past, inactive, outstanding } where the first three are
 * arrays of entries: { kind: "single" | "series", ... }.
 */
export function groupClientBookings(rows, { today = venueToday() } = {}) {
  const singles = [];
  const seriesById = new Map();

  for (const b of rows) {
    if (!b.series_id) {
      singles.push({ kind: "single", key: `b${b.id}`, booking: b, sessions: [b] });
      continue;
    }
    if (!seriesById.has(b.series_id)) {
      seriesById.set(b.series_id, { kind: "series", key: `s${b.series_id}`, sessions: [] });
    }
    seriesById.get(b.series_id).sessions.push(b);
  }

  for (const s of seriesById.values()) {
    s.sessions.sort((a, b) => a.date.localeCompare(b.date));
    // The holder carries the series' deposit and its title, and is what the
    // public listing hangs off — so it's the entry's representative row.
    s.booking = s.sessions.find((r) => r.is_deposit_holder) || s.sessions[0];
  }

  const entries = [...singles, ...seriesById.values()];
  const upcoming = [];
  const past = [];
  const inactive = [];

  for (const e of entries) {
    // "Standing" is the inverse of cancelled/denied/expired, NOT the live set —
    // a completed booking is one that HAPPENED, and belongs under "already
    // happened" rather than "not going ahead".
    const standing = e.sessions.filter((r) => !PORTAL_DEAD_STATUSES.includes(r.status));
    // A series is "upcoming" while ANY session is still ahead — a course whose
    // first weeks have passed hasn't finished.
    const ahead = standing.filter((r) => r.date >= today);
    e.outstanding = e.sessions.reduce((sum, r) => sum + amountOutstanding(r), 0);
    e.nextDate = ahead.length ? ahead[0].date : null;
    e.lastDate = e.sessions.length ? e.sessions[e.sessions.length - 1].date : null;

    if (!standing.length) inactive.push(e);
    else if (ahead.length) upcoming.push(e);
    else past.push(e);
  }

  upcoming.sort((a, b) => (a.nextDate || "").localeCompare(b.nextDate || ""));
  past.sort((a, b) => (b.lastDate || "").localeCompare(a.lastDate || ""));
  inactive.sort((a, b) => (b.lastDate || "").localeCompare(a.lastDate || ""));

  return {
    upcoming,
    past,
    inactive,
    outstanding: upcoming.reduce((sum, e) => sum + e.outstanding, 0),
  };
}

/** How many free bookings each tenant gets per calendar year. */
export function tenantFreeAllowance() {
  return Number(getSetting("tenant_free_bookings", "2")) || 0;
}

// A tenant's free booking is one that's tagged to them, priced at $0, still
// standing, and not archived. Cancelled / denied / expired ones hand the credit
// back. A recurring series is ONE booking however many sessions it has, hence
// the grouping key.
const FREE_BOOKING_SQL = `
  SELECT tenant_id, COALESCE('s' || series_id, 'b' || id) AS series_key
    FROM bookings
   WHERE tenant_id IS NOT NULL
     AND total = 0
     AND archived = 0
     AND status IN ('held', 'reserved', 'confirmed', 'completed')
     AND date >= ? AND date <= ?
   GROUP BY tenant_id, series_key
`;

/**
 * Free bookings used per tenant in `year`, as { [tenantId]: count }. Counted by
 * EVENT date, not approval date — a tenant thinks of the perk in terms of when
 * they actually used the space.
 */
export function tenantFreeBookingUsage(year) {
  const rows = db
    .prepare(
      `SELECT tenant_id, COUNT(*) AS used FROM (${FREE_BOOKING_SQL}) GROUP BY tenant_id`
    )
    .all(`${year}-01-01`, `${year}-12-31`);
  return Object.fromEntries(rows.map((r) => [r.tenant_id, r.used]));
}

/** Free bookings a single tenant has used in `year`. */
export function tenantFreeBookingsUsed(tenantId, year) {
  if (!tenantId) return 0;
  return tenantFreeBookingUsage(year)[tenantId] || 0;
}

/** Tag (or untag) the tenant a booking belongs to. Applies across a series. */
export function setBookingTenant(id, tenantId) {
  const booking = getBooking(id);
  if (!booking) return null;
  const value = tenantId ? Number(tenantId) : null;
  if (booking.series_id) {
    db.prepare("UPDATE bookings SET tenant_id = ? WHERE series_id = ?").run(value, booking.series_id);
  } else {
    db.prepare("UPDATE bookings SET tenant_id = ? WHERE id = ?").run(value, id);
  }
  return getBooking(id);
}

/**
 * Hide a booking from the admin list without deleting it — the payment record,
 * activity trail and Square invoice id all survive. Reversible via unarchive.
 */
export function archiveBooking(id) {
  db.prepare("UPDATE bookings SET archived = 1 WHERE id = ?").run(id);
  return getBooking(id);
}

/** Put an archived booking back in the list. */
export function unarchiveBooking(id) {
  db.prepare("UPDATE bookings SET archived = 0 WHERE id = ?").run(id);
  return getBooking(id);
}

/** Archive every booking in a series at once (they're approved/cancelled as one). */
export function archiveSeries(seriesId, archived = true) {
  db.prepare("UPDATE bookings SET archived = ? WHERE series_id = ?").run(archived ? 1 : 0, seriesId);
  return getSeries(seriesId);
}

/**
 * Pending (unapproved) requests, collapsed the same way the admin Requests view
 * shows them: one entry per single booking, one per recurring series (anchored
 * at its holder). Returns { count, items } where each item is a compact summary.
 */
export function listPendingRequestSummary() {
  const pending = listBookings({ status: "pending", sort: "created_asc" });
  const seenSeries = new Set();
  const items = [];
  for (const b of pending) {
    if (b.series_id) {
      if (seenSeries.has(b.series_id)) continue;
      seenSeries.add(b.series_id);
      const rows = getSeries(b.series_id).filter((r) => r.status === "pending");
      if (!rows.length) continue;
      const holder = rows.find((r) => r.is_deposit_holder) || rows[0];
      items.push({ kind: "series", name: holder.client_name, space: holder.space, date: holder.date, sessions: rows.length });
    } else {
      items.push({ kind: "single", name: b.client_name, space: b.space, date: b.date, sessions: 1 });
    }
  }
  return { count: items.length, items };
}

const REMINDER_TZ = "America/Denver"; // the venue's timezone (Mountain)

/** Today's date (YYYY-MM-DD) in the venue's timezone, drift-free. */
function reminderToday() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: REMINDER_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

/** Weekday in the venue's timezone: 0 = Sunday … 6 = Saturday. */
function reminderWeekday() {
  const wd = new Intl.DateTimeFormat("en-US", { timeZone: REMINDER_TZ, weekday: "short" }).format(new Date());
  return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(wd);
}

/**
 * Cron entry point: on business days (Mon–Fri), if any booking requests are
 * still unapproved, email the owner a nudge. Idempotent — guarded to send at
 * most once per calendar day (a settings key), so it's safe to call repeatedly.
 * Skips weekends. Pass { force: true } to bypass the weekend + once-a-day guards
 * (used for a manual test send).
 */
export async function runPendingRequestReminder({ force = false } = {}) {
  const weekday = reminderWeekday();
  if (!force && (weekday === 0 || weekday === 6)) return { skipped: "weekend", count: 0 };

  const { count, items } = listPendingRequestSummary();
  if (count === 0) return { skipped: "none", count: 0 };

  const today = reminderToday();
  if (!force && getSetting("pending_reminder_last_sent") === today) {
    return { skipped: "already_sent_today", count };
  }

  await emailOwnerPendingRequests(items, count);
  setSetting("pending_reminder_last_sent", today);
  return { ok: true, count };
}

/**
 * Save owner-adjusted pricing on a pending request (rate, hours, sessions,
 * deposit) and recompute the total. Used by the admin Requests view.
 */
export function updateBookingPricing(id, { rate, hours, sessions, deposit }) {
  const r = Number(rate) || 0;
  const h = Number(hours) || 0;
  const s = Math.max(1, Number(sessions) || 1);
  const d = Number(deposit) || 0;
  const total = computeTotal({ rate: r, hours: h, sessions: s, deposit: d });
  db.prepare(
    `UPDATE bookings SET rate = ?, hours = ?, sessions = ?, deposit = ?, total = ?
     WHERE id = ?`
  ).run(r, h, s, d, total, id);
  return total;
}

/**
 * Approve a pending request. Persists any final pricing, places a HELD booking
 * on the calendar (blocks the slot), and sets a payment deadline from the
 * configured payment window.
 *
 * Returns the updated booking row. Square invoice creation + the approval email
 * are layered on in build priorities 5 & 6; this function is the single place
 * those will hook into.
 */
export function approveBooking(id, pricing) {
  if (pricing) updateBookingPricing(id, pricing);

  const windowDays = Number(getSetting("payment_window_days", "3")) || 3;
  const holdExpires = new Date();
  holdExpires.setDate(holdExpires.getDate() + windowDays);
  const holdExpiresIso = holdExpires.toISOString();

  // Stamp today as the last reminder date so the approval email covers the
  // approval day; the payment-reminder cron then starts nudging from the next
  // day (see runPaymentReminders).
  db.prepare(
    `UPDATE bookings
       SET status = 'held', payment_status = 'unpaid', hold_expires_at = ?,
           payment_reminder_last_sent = ?
     WHERE id = ?`
  ).run(holdExpiresIso, venueToday(), id);

  // Mint the change-date token before the approval email is built, so the link
  // is present on the very first email the client gets.
  ensureRescheduleToken(id);

  scheduleInvoiceSweep();
  return getBooking(id);
}

/** Deny a pending request and release any hold. */
export function denyBooking(id) {
  db.prepare(
    "UPDATE bookings SET status = 'denied', hold_expires_at = NULL WHERE id = ?"
  ).run(id);
  scheduleInvoiceSweep();
  return getBooking(id);
}

/** Store the Square invoice id + payment link on a booking. */
export function setInvoiceInfo(id, { invoiceId, paymentLink }) {
  db.prepare(
    "UPDATE bookings SET square_invoice_id = ?, payment_link = ? WHERE id = ?"
  ).run(invoiceId ?? null, paymentLink ?? null, id);
  return getBooking(id);
}

/**
 * Mark a held booking as paid + confirmed. Returns the updated row.
 * (Confirmation email + host-invite are triggered by the caller in priority 7.)
 */
export function markBookingPaid(id) {
  db.prepare(
    "UPDATE bookings SET payment_status = 'paid', status = 'confirmed' WHERE id = ?"
  ).run(id);
  scheduleInvoiceSweep();
  return getBooking(id);
}

/** Expire a held booking whose payment window has passed (releases the slot). */
export function expireBooking(id) {
  db.prepare(
    "UPDATE bookings SET status = 'expired', hold_expires_at = NULL WHERE id = ?"
  ).run(id);
  return getBooking(id);
}

/**
 * Flip whether a booking wants a spot on the public calendar — the box the
 * client ticks (or doesn't) when they book, which nothing could change
 * afterwards until now.
 *
 * Worth setting even on an unpaid booking: confirmBookingPaid reads this flag
 * to decide whether to create the listing and email the host their link, so
 * turning it on early means payment does the work with the right wording.
 *
 * A recurring series is ONE decision — the listing lives on the holder session
 * and fans out across the rest — so every session carries the same flag and no
 * badge contradicts its siblings.
 */
export function setBookingPublicFlag(id, on) {
  const booking = getBooking(id);
  if (!booking) return null;
  const flag = on ? 1 : 0;
  if (booking.series_id) {
    db.prepare("UPDATE bookings SET is_public_event = ? WHERE series_id = ?").run(flag, booking.series_id);
  } else {
    db.prepare("UPDATE bookings SET is_public_event = ? WHERE id = ?").run(flag, id);
  }
  return getBooking(id);
}

/**
 * Owner override: keep an approved-but-unpaid hold on the calendar indefinitely
 * by clearing its expiry. releaseExpiredHolds only sweeps holds with a non-null
 * past hold_expires_at, so a null expiry never lapses — the slot stays reserved
 * while a deal is worked out. Reversible via reArmHold.
 */
export function keepBookingOnCalendar(id) {
  // Works before OR after auto-expiry: on a still-held booking it just stops the
  // countdown; on one that already expired it restores it to held. Either way it
  // sets the flag + clears the deadline so no sweep touches it again.
  db.prepare(
    "UPDATE bookings SET keep_on_calendar = 1, hold_expires_at = NULL, status = 'held' WHERE id = ? AND status IN ('held', 'expired')"
  ).run(id);
  return getBooking(id);
}

/** Reverse keepBookingOnCalendar: clear the flag + re-arm the payment window. */
export function reArmHold(id) {
  const windowDays = Number(getSetting("payment_window_days", "3")) || 3;
  const expires = new Date();
  expires.setDate(expires.getDate() + windowDays);
  db.prepare(
    "UPDATE bookings SET keep_on_calendar = 0, hold_expires_at = ? WHERE id = ? AND status = 'held'"
  ).run(expires.toISOString(), id);
  return getBooking(id);
}

/**
 * Held, unpaid bookings that are due a payment reminder today: the hold is still
 * live (hold_expires_at in the future — expired ones get the hold-expired email
 * instead), an invoice exists to link, and we haven't already reminded them
 * today. Series rows are 'reserved' (not 'held') so they're naturally excluded —
 * their invoicing is handled by the series-invoices cron.
 */
export function listPaymentRemindersDue(now = new Date()) {
  const today = venueToday(now);
  return db
    .prepare(
      `SELECT * FROM bookings
        WHERE status = 'held'
          AND payment_status != 'paid'
          AND archived = 0
          AND payment_link IS NOT NULL AND payment_link != ''
          AND hold_expires_at IS NOT NULL AND hold_expires_at > ?
          AND (payment_reminder_last_sent IS NULL OR payment_reminder_last_sent != ?)
        ORDER BY hold_expires_at ASC`
    )
    .all(now.toISOString(), today);
}

/** Record that a payment reminder was sent for a booking today (venue date). */
export function markPaymentReminderSent(id, now = new Date()) {
  db.prepare("UPDATE bookings SET payment_reminder_last_sent = ? WHERE id = ?").run(venueToday(now), id);
  return getBooking(id);
}

/**
 * Held, unpaid bookings that should auto-expire — UNLESS kept on the calendar.
 * Two triggers: the payment window lapsed (hold_expires_at in the past), or the
 * event date itself has passed (a deadline-less hold that was never resolved).
 * keep_on_calendar = 1 exempts a booking from both.
 */
export function listExpiredHolds(now = new Date()) {
  const today = venueToday(now);
  return db
    .prepare(
      `SELECT * FROM bookings
        WHERE status = 'held' AND payment_status != 'paid' AND keep_on_calendar = 0
          AND (
            (hold_expires_at IS NOT NULL AND hold_expires_at < ?)
            OR (date IS NOT NULL AND date < ?)
          )`
    )
    .all(now.toISOString(), today);
}

// ---------------------------------------------------------------------------
// Restore (un-deny) with conflict check
// ---------------------------------------------------------------------------

/**
 * Check whether restoring `booking` would collide with anything now standing in
 * its old slot. Returns null when clear, else:
 *   { kind: "booking", booking }  — another reservation is in the way
 *   { kind: "closure", closure }  — the owner has since closed that time
 *
 * Two bugs lived here: the status list was hardcoded to ('held','confirmed'),
 * which silently ignored `reserved` — i.e. EVERY recurring-series session — and
 * `completed`; and closures weren't consulted at all, so a booking could be
 * restored onto a day the owner had since closed. Both now go through the same
 * vocabulary as every other availability check (BLOCKING_STATUSES + closures).
 *
 * The restored booking's own slot is still expanded by the cleanup buffer on
 * BOTH sides — deliberately stricter than isSlotAvailable, which only buffers
 * after each existing booking. Restoring squeezes a booking back into a calendar
 * that has moved on, so erring toward "ask a human" is the right bias here.
 */
export function findRestoreConflict(booking) {
  if (!booking) return null;
  const bufferHours = spaceBufferHours(booking.space);

  const rawStart = toHour(booking.start_time);
  const rawEnd = rawStart + Number(booking.hours);
  const start = rawStart - bufferHours;
  const end = rawEnd + bufferHours;

  // Closures are hard blocks and carry no buffer of their own, so they're tested
  // against the booking's actual hours rather than the buffered span.
  const closure = getClosureIntervals(booking.space, booking.date).find(
    (iv) => rawStart < iv.end && rawEnd > iv.start
  );
  if (closure) return { kind: "closure", closure };

  const placeholders = BLOCKING_STATUSES.map(() => "?").join(",");
  const others = db
    .prepare(
      `SELECT * FROM bookings
        WHERE space = ? AND date = ? AND id != ?
          AND archived = 0
          AND status IN (${placeholders})`
    )
    .all(booking.space, booking.date, booking.id, ...BLOCKING_STATUSES);

  for (const o of others) {
    const oStart = toHour(o.start_time);
    const oEnd = oStart + Number(o.hours) + bufferHours; // buffer after the other
    if (start < oEnd && end > oStart) return { kind: "booking", booking: o };
  }
  return null;
}

/**
 * Restore a denied booking back to `toStatus` ("pending" by default, or
 * "held"). Caller must run findRestoreConflict first and block on conflict.
 */
export function restoreBooking(id, toStatus = "pending") {
  const status = toStatus === "held" ? "held" : "pending";
  // Restoring to held re-opens the payment window; reset the reminder clock so
  // nudges start fresh from the next day rather than firing immediately.
  db.prepare(
    "UPDATE bookings SET status = ?, restored_at = datetime('now'), payment_reminder_last_sent = ? WHERE id = ?"
  ).run(status, status === "held" ? venueToday() : null, id);
  scheduleInvoiceSweep();
  return getBooking(id);
}

// ---------------------------------------------------------------------------
// Cancellation & refund (owner-initiated)
// ---------------------------------------------------------------------------

/** Rental-only portion (excludes the refundable deposit). */
export function rentalAmount(booking) {
  return Math.round(
    (Number(booking.rate) || 0) *
      (Number(booking.hours) || 0) *
      Math.max(1, Number(booking.sessions) || 1) *
      100
  ) / 100;
}

/**
 * Quote a cancellation against the configured policy. Returns:
 *   side          "before" | "within"  (relative to the cutoff)
 *   cutoffHours   the configured cutoff
 *   refundType    "full" | "deposit_only" | "none"
 *   refundAmount  dollars to refund
 *   rentalForfeited  dollars of rental the client loses (0 if full refund)
 *   hasPayment    whether there's a captured payment to refund via Square
 */
export function cancellationQuote(booking, now = new Date()) {
  const cutoffHours = Number(getSetting("cancellation_cutoff_hours", "72")) || 72;
  const beforePolicy = getSetting("refund_before_cutoff", "full");
  const withinPolicy = getSetting("refund_within_cutoff", "deposit_only");

  const start = getEventStart(booking);
  const msUntil = start ? start.getTime() - now.getTime() : 0;
  const side = msUntil > cutoffHours * 3600 * 1000 ? "before" : "within";
  const policy = side === "before" ? beforePolicy : withinPolicy;

  // For a recurring-series date, the deposit is billed on a separate invoice and
  // resolved once at series end — never part of a single session's cancellation.
  // So a per-date cancel refunds rental only (full before cutoff, nothing within).
  const deposit = booking.series_id ? 0 : Number(booking.deposit) || 0;
  // Part of the deposit is kept for cleaning & incidentals, except when they
  // cancel with enough notice: then everything comes back, as it always did.
  const kept = booking.series_id || policy === "full" ? 0 : depositKept(booking);
  // Time added after paying, not paid for yet, was never collected.
  const rental = Math.max(0, rentalAmount(booking) - unpaidChargesTotal(booking.id));
  const hasPayment = booking.payment_status === "paid";

  let refundType = policy; // "full" | "deposit_only"
  let refundAmount = (policy === "full" ? rental + deposit : deposit) - kept;
  let rentalForfeited = policy === "full" ? 0 : rental;

  // Nothing was captured yet (pending/held) → nothing to refund.
  if (!hasPayment) {
    refundType = "none";
    refundAmount = 0;
    rentalForfeited = 0;
  }

  return {
    side,
    cutoffHours,
    refundType,
    refundAmount: Math.round(refundAmount * 100) / 100,
    rentalForfeited: Math.round(rentalForfeited * 100) / 100,
    hasPayment,
    deposit,
    kept,
    rental,
  };
}

/**
 * Mark a booking cancelled and record the refund. Frees the slot automatically
 * (cancelled is not a blocking status). The actual Square refund is issued by
 * the caller (admin action) before calling this.
 */
export function cancelBooking(id, { refundAmount, refundType, cancelledBy }) {
  db.prepare(
    `UPDATE bookings
       SET status = 'cancelled',
           cancelled_at = datetime('now'),
           cancelled_by = ?,
           refund_amount = ?,
           refund_type = ?,
           payment_status = CASE WHEN ? > 0 THEN 'refunded' ELSE payment_status END,
           hold_expires_at = NULL
     WHERE id = ?`
  ).run(
    cancelledBy ?? null,
    Number(refundAmount) || 0,
    refundType ?? "none",
    Number(refundAmount) || 0,
    id
  );
  scheduleInvoiceSweep();
  return getBooking(id);
}

// ---------------------------------------------------------------------------
// Stale bills: a booking that's off the calendar (expired, cancelled, denied)
// keeps its Square invoice open. Its bill must stop being payable as soon as
// its date isn't open anymore. lib/payments.js voidStaleInvoices() does the
// cancelling; these are the reads/writes it needs.
// ---------------------------------------------------------------------------

/** Statuses that mean the booking no longer holds its date. */
export const OFF_CALENDAR_STATUSES = ["expired", "cancelled", "denied"];

/**
 * Off-calendar bookings with an unpaid bill (or an unpaid series deposit bill)
 * the site hasn't cancelled yet.
 */
export function listOffCalendarUnpaidBills() {
  const placeholders = OFF_CALENDAR_STATUSES.map(() => "?").join(",");
  return db
    .prepare(
      `SELECT * FROM bookings
        WHERE status IN (${placeholders})
          AND invoice_voided_at IS NULL
          AND (
            (square_invoice_id IS NOT NULL AND square_invoice_id != '' AND payment_status = 'unpaid')
            OR (is_deposit_holder = 1 AND deposit_invoice_id IS NOT NULL AND deposit_invoice_id != ''
                AND deposit_payment_status = 'unpaid')
          )
        ORDER BY date, id`
    )
    .all(...OFF_CALENDAR_STATUSES);
}

/** Remember that this booking's open bill(s) were cancelled in Square. */
export function markInvoiceVoided(id) {
  db.prepare("UPDATE bookings SET invoice_voided_at = datetime('now') WHERE id = ?").run(id);
  return getBooking(id);
}

/**
 * Record a payment on a booking that's no longer on the calendar, WITHOUT
 * putting it back on the calendar. The money needs to go back to the client.
 */
export function markPaidOffCalendar(id) {
  db.prepare("UPDATE bookings SET payment_status = 'paid' WHERE id = ?").run(id);
  return getBooking(id);
}

/**
 * Something just changed who holds which slot. Ask payments.js to cancel any
 * bill whose date isn't open anymore. Loaded lazily: payments.js imports this
 * module, so a static import would be a cycle. Runs after the current write
 * and never throws into the caller.
 */
export function scheduleInvoiceSweep() {
  setTimeout(() => {
    import("./payments.js")
      .then((m) => m.voidStaleInvoices())
      .catch((err) => console.error("[bookings] stale-bill sweep failed:", err.message));
  }, 0);
}
