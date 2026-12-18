import { nanoid } from "nanoid";
import {
  getBooking,
  markBookingPaid,
  expireBooking,
  listExpiredHolds,
  updateBookingPricing,
  setInvoiceInfo,
  listPaymentRemindersDue,
  markPaymentReminderSent,
  ensureRescheduleToken,
  findRestoreConflict,
  listOffCalendarUnpaidBills,
  markInvoiceVoided,
  markPaidOffCalendar,
  OFF_CALENDAR_STATUSES,
} from "./bookings.js";
import { createHostListingDraft } from "./catalog.js";
import {
  createBookingInvoice,
  cancelInvoice,
} from "./square.js";
import {
  emailClientConfirmed,
  emailClientHoldExpired,
  emailClientPaymentLink,
  emailHostInvite,
  emailOwnerLatePayment,
} from "./email.js";
import { logActivity, logEmail } from "./activity.js";
import { rememberPayment } from "./payment-details.js";
import { spaceName, formatDate, formatMoney, venueToday } from "./constants.js";

const SYSTEM = { actorUserId: null, actorName: "system" };

/**
 * Re-email the client the payment link for an unpaid booking, without changing
 * anything. Used by the ⋯ "Resend invoice" action. Returns { ok } or an error
 * code the caller turns into a toast.
 */
export async function resendInvoice(id, actor = SYSTEM) {
  const booking = getBooking(id);
  if (!booking) return { error: "not_found" };
  if (booking.payment_status === "paid") return { error: "already_paid" };
  if (!booking.payment_link) return { error: "no_invoice" };

  const res = await emailClientPaymentLink(booking, { reason: "resend" });
  logEmail({
    bookingId: id,
    eventType: "invoice_resent",
    description: `Payment link resent · ${formatMoney(booking.total)}`,
    recipientEmail: booking.client_email,
    amount: booking.total,
    sendResult: res,
    ...actor,
  });
  return { ok: true, booking };
}

/**
 * Reprice an already-approved (held) booking and issue a corrected invoice:
 * void the old Square invoice so the client never has two live links, create a
 * fresh one at the new price, and email it. If the new total is $0 the booking
 * is comped and confirmed outright (no invoice), matching the approval path.
 * Guarded to unpaid bookings only — never touches one that's been paid.
 */
export async function reissueInvoice(id, pricing, actor = SYSTEM, { email = true } = {}) {
  const before = getBooking(id);
  if (!before) return { error: "not_found" };
  if (before.payment_status === "paid" || before.status === "confirmed") {
    return { error: "already_paid" };
  }

  updateBookingPricing(id, pricing);
  let booking = getBooking(id);

  // Void the previous invoice so only the corrected one is payable. Best-effort:
  // a cancel failure (e.g. Square hiccup) shouldn't block issuing the new one,
  // but we surface it so the owner can void the stale link by hand if needed.
  let staleInvoiceWarning = null;
  if (before.square_invoice_id) {
    try {
      const r = await cancelInvoice(before.square_invoice_id);
      if (r.skipped === "already_paid") return { error: "already_paid" };
    } catch (err) {
      console.error(`[payments] could not cancel old invoice for #${id}:`, err.message);
      staleInvoiceWarning = err.message;
    }
  }
  setInvoiceInfo(id, { invoiceId: null, paymentLink: null });

  const comped = Number(booking.total) === 0;
  if (comped) {
    await confirmBookingPaid(id, actor, { comped: true });
    logActivity({
      bookingId: id,
      eventType: "invoice_reissued",
      description: "Repriced to free of charge · booking confirmed, no invoice",
      amount: 0,
      ...actor,
    });
    return { booking: getBooking(id), comped: true };
  }

  const { invoiceId, paymentLink } = await createBookingInvoice(booking);
  booking = setInvoiceInfo(id, { invoiceId, paymentLink });
  // The caller can send the link in its own email instead (a time change).
  if (email) {
    const res = await emailClientPaymentLink(booking, { reason: "updated" });
    logEmail({
      bookingId: id,
      eventType: "invoice_reissued",
      description: `Invoice reissued · new total ${formatMoney(booking.total)}`,
      recipientEmail: booking.client_email,
      amount: booking.total,
      sendResult: res,
      ...actor,
    });
  }
  logActivity({
    bookingId: id,
    eventType: "invoice_reissued",
    description: `Repriced ${formatMoney(before.total)} → ${formatMoney(booking.total)} · new invoice sent`,
    amount: booking.total,
    ...actor,
  });
  return { booking, comped: false, staleInvoiceWarning };
}

/**
 * Orchestration for the payment → confirmation lifecycle (build priority 7).
 * Used by both the admin "mark as paid" action and the demo payment page so the
 * behavior is identical however payment is recorded.
 */

/**
 * Record payment for a held booking: confirm it, email the client, and — if the
 * booking was flagged as a public class/event — create the host-listing draft
 * and email the host their private posting link.
 */
export async function confirmBookingPaid(id, actor = SYSTEM, { comped, notify = true } = {}) {
  const current = getBooking(id);
  if (!current) return null;
  if (current.payment_status === "paid" && current.status === "confirmed") {
    return current; // idempotent — already done
  }

  // A payment on a booking that's off the calendar (its hold expired, or it was
  // cancelled or denied). Only an expired hold whose date is still open gets
  // its booking back. Otherwise the booking stays off the calendar and the
  // owner is told the money needs to go back.
  if (OFF_CALENDAR_STATUSES.includes(current.status)) {
    const late = lateDateCheck(current);
    if (current.status !== "expired" || !late.open) {
      return recordLatePayment(current, current.status === "expired" ? late.reason : current.status);
    }
    logActivity({
      bookingId: current.id,
      eventType: "late_payment_confirmed",
      description: `Paid after the hold expired · ${spaceName(current.space)} on ${formatDate(current.date)} was still open, so the booking is back on`,
      amount: current.total,
      ...actor,
    });
  }

  // A comped booking skips approval entirely, so this may be the first chance
  // to mint the change-date token before the confirmation email is built.
  ensureRescheduleToken(id);
  const booking = markBookingPaid(id);
  // A $0 booking was never invoiced, so no payment can have arrived — treat it
  // as comped however we got here (admin "Mark as paid", the series cron, …)
  // unless the caller says otherwise.
  const isComped = comped ?? Number(booking.total) === 0;

  // Payment received. Attributed to whoever recorded it (an admin "Mark as
  // paid", or "system" for the Square webhook / client checkout). A comped
  // booking never had an invoice, so it logs as a waiver rather than a payment.
  logActivity({
    bookingId: booking.id,
    eventType: isComped ? "comped" : "payment_received",
    description: isComped
      ? "Booked free of charge · no invoice sent"
      : `Payment received · ${formatMoney(booking.total)}`,
    amount: booking.total,
    ...actor,
  });
  // How they paid (card and receipt), for their Activity. In the background:
  // a slow Square mustn't hold up the confirmation.
  if (!isComped && booking.square_invoice_id) void rememberPayment(booking.square_invoice_id);

  try {
    // notify=false is for a comped series, where one approval email already
    // covers every session — a per-session confirmation would be spam.
    if (notify) {
      const res = await emailClientConfirmed(booking);
      logEmail({
        bookingId: booking.id,
        eventType: "confirmation_sent",
        description: "Confirmation sent",
        recipientEmail: booking.client_email,
        sendResult: res,
      });
    }

    // For a recurring series, only the holder (first session) triggers the
    // single public-calendar listing invite — not every paid session.
    if (booking.is_public_event && (!booking.series_id || booking.is_deposit_holder)) {
      // The listing can already exist: the owner may have switched this booking
      // to public before it was paid. createHostListingDraft is idempotent and
      // returns that EXISTING row, so the invite must carry the row's own token
      // — emailing the token minted here would send a link never stored on any
      // row, and the host would land on "Link not found".
      const listing = createHostListingDraft(booking, nanoid(24));
      // If they've already filled the listing in, there's nothing to invite
      // them to do; re-sending would read as a request to start over.
      if (!listing.host_posted) {
        const inviteRes = await emailHostInvite(booking, listing.host_token);
        logEmail({
          bookingId: booking.id,
          eventType: "host_invite_sent",
          description: "Host listing invite sent",
          recipientEmail: booking.client_email,
          sendResult: inviteRes,
        });
      }
    }
  } catch (err) {
    console.error("[payments] confirmation email error:", err.message);
  }

  return booking;
}

/**
 * Send a payment reminder to every client whose approved booking is still
 * unpaid and within its hold window, at most once per day per booking. Runs
 * daily from a cron; the approval day is skipped (approveBooking stamps it) so
 * the first nudge lands the day after approval. Returns the count sent.
 */
export async function runPaymentReminders(now = new Date()) {
  const due = listPaymentRemindersDue(now);
  let sent = 0;
  for (const b of due) {
    try {
      const res = await emailClientPaymentLink(b, { reason: "reminder" });
      markPaymentReminderSent(b.id, now);
      logEmail({
        bookingId: b.id,
        eventType: "payment_reminder_sent",
        description: `Payment reminder sent · ${formatMoney(b.total)}`,
        recipientEmail: b.client_email,
        amount: b.total,
        sendResult: res,
        ...SYSTEM,
      });
      sent++;
    } catch (err) {
      console.error(`[payments] payment reminder failed for #${b.id}:`, err.message);
    }
  }
  return sent;
}

/**
 * Release any held bookings whose payment window has lapsed (reopens the slot)
 * and notify those clients. Returns the number released. Safe to call on each
 * admin page load (a cron would do this in production).
 */
export async function releaseExpiredHolds() {
  const today = venueToday();
  const expired = listExpiredHolds();
  for (const b of expired) {
    expireBooking(b.id);
    const eventPassed = b.date && b.date < today;
    logActivity({
      bookingId: b.id,
      eventType: "hold_expired",
      description: eventPassed
        ? `Hold expired — event date (${formatDate(b.date)}) passed unpaid, ${spaceName(b.space)} reopened`
        : `Hold expired — ${spaceName(b.space)} on ${formatDate(b.date)} reopened`,
      ...SYSTEM,
    });
    // Only notify the client when the payment window lapsed BEFORE the event.
    // Emailing "your hold expired" about an event that already happened is
    // confusing, so skip it for the past-event cleanup case.
    if (eventPassed) continue;
    try {
      const res = await emailClientHoldExpired(b);
      logEmail({
        bookingId: b.id,
        eventType: "hold_expired_sent",
        description: "Hold-expired notice sent",
        recipientEmail: b.client_email,
        sendResult: res,
      });
    } catch (err) {
      console.error("[payments] hold-expired email error:", err.message);
    }
  }
  // Released dates may also mean some old bills aren't payable anymore.
  await voidStaleInvoices();
  return expired.length;
}

// ---------------------------------------------------------------------------
// Bills on dates that aren't open anymore
// ---------------------------------------------------------------------------

/**
 * Is an off-calendar booking's date still open for it? Open means the date
 * hasn't passed and nothing else (booking or closure) now sits in its slot.
 * Returns { open, reason } where reason is "passed" | "taken" | "closed".
 */
export function lateDateCheck(b) {
  if (!b?.date || b.date < venueToday()) return { open: false, reason: "passed" };
  const conflict = findRestoreConflict(b);
  if (conflict?.kind === "closure") return { open: false, reason: "closed" };
  if (conflict) return { open: false, reason: "taken" };
  return { open: true, reason: null };
}

const LATE_REASON_TEXT = {
  passed: "the date has passed",
  taken: "another booking now has that time",
  closed: "that time is now closed",
  cancelled: "the booking was cancelled",
  denied: "the booking was denied",
};

/**
 * Money landed on a bill whose date isn't open for it anymore (the rare case
 * where a client paid before the site cancelled the bill). Keep the booking off
 * the calendar, log it, and email the owner to refund. No automatic refund:
 * the owner refunds with the booking's Cancel button (full refund).
 */
async function recordLatePayment(b, reason) {
  const booking = markPaidOffCalendar(b.id);
  const why = LATE_REASON_TEXT[reason] || "the date isn't open anymore";
  logActivity({
    bookingId: b.id,
    eventType: "late_payment_refund_needed",
    description: `Paid ${formatMoney(b.total)} after ${why} · not put back on the calendar, refund needed`,
    amount: b.total,
    ...SYSTEM,
  });
  if (booking.square_invoice_id) void rememberPayment(booking.square_invoice_id);
  try {
    const res = await emailOwnerLatePayment(booking, { why });
    logEmail({
      bookingId: b.id,
      eventType: "owner_notified",
      description: "Owner told a late payment needs a refund",
      recipientEmail: null,
      sendResult: res,
    });
  } catch (err) {
    console.error("[payments] late-payment owner email error:", err.message);
  }
  return booking;
}

let sweepRunning = false;
let sweepAgain = false;

/**
 * Cancel the Square bill of every off-calendar booking whose date isn't open
 * anymore, so nobody can pay for a date they can't have:
 *   - cancelled or denied bookings: always
 *   - expired holds: once the date passes or another booking/closure takes it
 * An expired hold whose date is still open keeps its bill payable. Runs from the
 * daily cron, after holds are released, and right after any booking change
 * that could take a slot. Never cancels a bill money has landed on.
 */
export async function voidStaleInvoices() {
  if (sweepRunning) {
    sweepAgain = true;
    return 0;
  }
  sweepRunning = true;
  let voided = 0;
  try {
    do {
      sweepAgain = false;
      for (const b of listOffCalendarUnpaidBills()) {
        let reason = b.status; // cancelled | denied
        if (b.status === "expired") {
          const check = lateDateCheck(b);
          if (check.open) continue; // still open: the bill stays payable
          reason = check.reason;
        }
        try {
          let paid = false;
          if (b.square_invoice_id && b.payment_status === "unpaid") {
            const r = await cancelInvoice(b.square_invoice_id);
            if (r.skipped === "already_paid") paid = true;
          }
          if (b.is_deposit_holder && b.deposit_invoice_id && b.deposit_payment_status === "unpaid") {
            await cancelInvoice(b.deposit_invoice_id);
          }
          // Money landed first: leave it for the payment handler, which keeps
          // the booking off the calendar and asks for a refund.
          if (paid) continue;
          markInvoiceVoided(b.id);
          voided++;
          logActivity({
            bookingId: b.id,
            eventType: "invoice_voided",
            description: `Bill cancelled in Square · ${LATE_REASON_TEXT[reason] || "date not open"}`,
            amount: b.total,
            ...SYSTEM,
          });
        } catch (err) {
          console.error(`[payments] could not cancel bill for booking #${b.id}:`, err.message);
        }
      }
    } while (sweepAgain);
  } finally {
    sweepRunning = false;
  }
  return voided;
}
