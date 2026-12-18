import fs from "node:fs";
import path from "node:path";
import {
  venueDayOf,
  spaceName,
  formatDate,
  formatDateShort,
  formatTime,
  formatMoney,
  depositKept,
  depositBack,
} from "./constants.js";
import { db, getContentValue } from "./db.js";
import { requestRecipients, reminderRecipients, replyToAddress, notifyList } from "./notify.js";
import { ensureClientPortalToken } from "./portal.js";

/** Optional "add our shared calendar" line for invite emails. */
function calendarShareHtml() {
  const url = getContentValue("calendar_share_url", "");
  if (!url) return "";
  return `<p style="font-size:13px;color:#5b5147">Want our shared events calendar? <a href="${url}">Add it here</a> to see everything happening at The Alley.</p>`;
}

/**
 * Email delivery with a graceful fallback chain:
 *   1. Resend       (if RESEND_API_KEY)         — via fetch, no SDK
 *   2. SMTP/Gmail   (if SMTP_HOST + SMTP_USER)  — via nodemailer
 *   3. Console log  (otherwise)                 — so the demo always "sends"
 *
 * Every template is warm and on-brand, signed off as The Alley On Center.
 */

const FROM = process.env.EMAIL_FROM || "The Alley On Center <thealleyoncenter@gmail.com>";
const APP_URL = process.env.APP_URL || "http://localhost:3000";

// Owner-facing addresses and the reply-to are resolved PER SEND, not at import,
// because they're settings the owner can edit in admin — see lib/notify.js.

function deliveryMode() {
  if (process.env.RESEND_API_KEY) return "resend";
  if (process.env.SMTP_HOST && process.env.SMTP_USER) return "smtp";
  return "console";
}

/**
 * Send an email. `attachments` is an array of { filename, path } (local files).
 * Returns { mode, ok, id } — `id` is the provider's message id when available
 * (used to reconcile delivery-status webhooks); null otherwise.
 */
export async function sendEmail({ to, subject, html, text, attachments = [], archive = false }) {
  const result = await deliver({ to, subject, html, text, attachments });
  if (archive) archiveCopy({ to, subject, html, attachments, mode: result.mode, ok: result.ok });
  return result;
}

/**
 * Keep a copy for the recipient's account inbox. Opt-in per template
 * (`archive: true`), never the default: owner notifications, password resets
 * and backups (which carry the whole database) must never land in anyone's
 * inbox. Never throws — a failed copy mustn't fail the send.
 */
function archiveCopy({ to, subject, html, attachments = [], mode, ok }) {
  try {
    const insert = db.prepare(
      "INSERT INTO sent_emails (to_email, subject, html, attachments, mode, ok) VALUES (?, ?, ?, ?, ?, ?)"
    );
    const names = attachments.length ? JSON.stringify(attachments.map((a) => a.filename)) : null;
    for (const r of Array.isArray(to) ? to : [to]) {
      const email = String(r || "").trim().toLowerCase();
      if (email) insert.run(email, subject, html, names, mode, ok ? 1 : 0);
    }
  } catch (err) {
    console.error("[email] couldn't keep an inbox copy:", err.message);
  }
}

/** Put a message in someone's account inbox WITHOUT emailing it. */
export function postToInbox({ to, subject, html }) {
  archiveCopy({ to, subject, html, mode: "inbox", ok: true });
}

async function deliver({ to, subject, html, text, attachments = [] }) {
  const mode = deliveryMode();
  const body = text || stripHtml(html);
  // `to` may be a single address or a list (owner notifications fan out to
  // whatever addresses are configured in admin).
  const recipients = Array.isArray(to) ? to : [to];
  const replyTo = replyToAddress();

  if (mode === "console") {
    console.log(
      `\n══════════ ✉️  EMAIL (console fallback) ══════════\n` +
        `To:      ${recipients.join(", ")}\n` +
        `From:    ${FROM}\n` +
        `Subject: ${subject}\n` +
        (attachments.length
          ? `Attach:  ${attachments.map((a) => a.filename).join(", ")}\n`
          : "") +
        `------------------------------------------------\n` +
        `${body}\n` +
        `════════════════════════════════════════════════\n`
    );
    return { mode, ok: true, id: null };
  }

  try {
    if (mode === "resend") {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: FROM,
          to: recipients,
          reply_to: replyTo,
          subject,
          html,
          attachments: attachments.map((a) => ({
            filename: a.filename,
            content: fs.readFileSync(a.path).toString("base64"),
          })),
        }),
      });
      if (!res.ok) throw new Error(`Resend ${res.status}: ${await res.text()}`);
      const json = await res.json().catch(() => ({}));
      return { mode, ok: true, id: json?.id || null };
    }

    if (mode === "smtp") {
      const nodemailer = (await import("nodemailer")).default;
      const transport = nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: Number(process.env.SMTP_PORT || 587),
        secure: Number(process.env.SMTP_PORT) === 465,
        auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
      });
      const info = await transport.sendMail({ from: FROM, replyTo, to: recipients, subject, html, text: body, attachments });
      return { mode, ok: true, id: info?.messageId || null };
    }
  } catch (err) {
    console.error(`[email] ${mode} send failed, logging instead:`, err.message);
    console.log(`\n✉️  (failed ${mode}) To: ${recipients.join(", ")} · ${subject}\n${body}\n`);
    return { mode: "console", ok: false, id: null };
  }
}

function stripHtml(html = "") {
  return html
    // Keep where a link goes — a plain-text body (and the console log) is no use without it.
    .replace(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (m, href, label) =>
      label.replace(/<[^>]+>/g, "").trim() === href ? href : `${label} (${href})`
    )
    .replace(/<\/(p|div|h[1-6]|li|tr)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ---------------------------------------------------------------------------
// Brand shell + signature
// ---------------------------------------------------------------------------

const SIGNATURE = `
  <p style="margin-top:28px;color:#5b5147;font-size:14px;line-height:1.6">
    Warmly,<br/>
    <strong style="color:#1c1815">The Alley On Center</strong><br/>
    <a href="mailto:thealleyoncenter@gmail.com" style="color:#8a6726">thealleyoncenter@gmail.com</a> · (435) 512-4608<br/>
    Logan, Utah
  </p>`;

function shell(innerHtml) {
  return `<div style="background:#f7f1e6;padding:32px 0;font-family:Archivo,Helvetica,Arial,sans-serif">
    <div style="max-width:560px;margin:0 auto;background:#fffdf8;border:1px solid #1c181510;border-radius:16px;padding:32px 36px">
      <div style="font-family:Georgia,serif;font-size:20px;font-weight:600;color:#1c1815;border-bottom:1px solid #1c181510;padding-bottom:16px;margin-bottom:24px">
        The Alley <span style="color:#b08433">On Center</span>
      </div>
      <div style="color:#2c2620;font-size:15px;line-height:1.65">${innerHtml}</div>
      ${SIGNATURE}
    </div>
  </div>`;
}

/** The branded letter around some HTML — the account tour's sample emails use it. */
export function emailShell(innerHtml) {
  return shell(innerHtml);
}

function bookingSummaryHtml(b) {
  return `<table style="width:100%;border-collapse:collapse;margin:16px 0;font-size:14px">
    ${[
      ["Space", spaceName(b.space)],
      ["Date", formatDate(b.date)],
      ["Time", `${formatTime(b.start_time)} · ${b.hours} hours`],
      ["Total", formatMoney(b.total)],
    ]
      .map(
        ([k, v]) =>
          `<tr><td style="padding:6px 0;color:#5b5147">${k}</td><td style="padding:6px 0;text-align:right;font-weight:600;color:#1c1815">${v}</td></tr>`
      )
      .join("")}
  </table>`;
}

/**
 * A quiet link to the client's own "all my bookings" page.
 *
 * ⚠️ Minting the token is a side effect of composing the email, which is why
 * this lives here rather than at each call site: the link goes into five
 * templates sent from a dozen places, and threading a token through all of them
 * is how one gets missed and ships a dead button. ensureClientPortalToken is
 * idempotent, so composing the same email twice is harmless.
 *
 * Only imported from lib/portal.js, which deliberately has no booking imports —
 * lib/bookings.js imports THIS file, so anything heavier would close the loop.
 */
function clientPortalHtml(email, { lead = "See all your bookings, and what's paid:" } = {}) {
  const token = ensureClientPortalToken(email);
  if (!token) return "";
  return `
    <p style="margin-top:22px;padding-top:16px;border-top:1px solid #e4ddd0;font-size:13px;color:#5b5147">
      ${lead}
      <a href="${APP_URL}/my-bookings/${token}" style="color:#8a6a29;font-weight:600">Your bookings →</a><br/>
      <span style="color:#8c8376">This link is just for you — bookmark it and it&rsquo;ll always be up to date.</span>
    </p>`;
}

const RENTAL_AGREEMENT_PATH = path.join(process.cwd(), "public", "rental-agreement.pdf");
function rentalAgreementAttachment() {
  if (fs.existsSync(RENTAL_AGREEMENT_PATH)) {
    return [{ filename: "Event Rental Agreement.pdf", path: RENTAL_AGREEMENT_PATH }];
  }
  return [];
}

// ---------------------------------------------------------------------------
// The 8 templates (section 9). Each returns a sendEmail() promise.
// ---------------------------------------------------------------------------

// 1 — Owner: new booking request
export function emailOwnerNewRequest(b) {
  const html = shell(`
    <p>You have a new booking request.</p>
    <p><strong>${escapeHtml(b.client_name)}</strong> would like to reserve a space.</p>
    ${bookingSummaryHtml(b)}
    <p style="font-size:14px;color:#5b5147">
      ${escapeHtml(b.event_type || "Event")} · ${escapeHtml(b.guests || "guests TBD")} ·
      Alcohol: ${b.alcohol ? "Yes" : "No"}${b.is_recurring ? ` · Recurring: ${escapeHtml(b.recurring_schedule || "yes")}` : ""}
      ${b.is_public_event ? " · Wants a public calendar listing" : ""}
    </p>
    ${b.notes ? `<p style="background:#efe6d6;padding:12px 14px;border-radius:8px;font-size:14px"><em>"${escapeHtml(b.notes)}"</em></p>` : ""}
    <p><a href="${APP_URL}/admin/requests" style="display:inline-block;background:#1c1815;color:#f7f1e6;text-decoration:none;padding:10px 20px;border-radius:999px;font-weight:600;font-size:14px">Review in admin →</a></p>
  `);
  return sendEmail({ to: requestRecipients(), subject: `New booking request — ${b.client_name}`, html });
}

// 2 — Client: request received
export function emailClientReceived(b) {
  const html = shell(`
    <p>Hi ${firstName(b.client_name)},</p>
    <p>Thank you for your request to gather with us at The Alley. We&rsquo;ve received it and <strong>no charge has been made</strong>.</p>
    ${bookingSummaryHtml(b)}
    <p>We&rsquo;ll review your request and get back to you within 24 hours. If it&rsquo;s approved, we&rsquo;ll send a secure payment link to confirm your date.</p>
  `);
  return sendEmail({ archive: true, to: b.client_email, subject: "We received your request — The Alley On Center", html });
}

// ---- Recurring series request emails ----

/** A compact list of every date in a series (rows ordered by series_index). */
function seriesDatesHtml(rows) {
  return `<table style="width:100%;border-collapse:collapse;margin:16px 0;font-size:14px">
    ${rows
      .map(
        (r, i) =>
          // The session's own name when they named them individually, else just
          // "Session N" (every date shares the series title).
          `<tr><td style="padding:6px 0;color:#5b5147">Session ${i + 1}${r.session_title ? ` · <em>${escapeHtml(r.session_title)}</em>` : ""}</td><td style="padding:6px 0;text-align:right;font-weight:600;color:#1c1815">${formatDate(r.date)} · ${formatTime(r.start_time)}</td></tr>`
      )
      .join("")}
  </table>`;
}

// Owner: new recurring series request (one email for the whole series).
export function emailOwnerNewSeriesRequest(holder, rows) {
  const html = shell(`
    <p>You have a new <strong>multi-session</strong> booking request — ${rows.length} sessions.</p>
    <p><strong>${escapeHtml(holder.client_name)}</strong> would like to reserve ${spaceName(holder.space)}, ${holder.hours} hours each${holder.event_title ? `, for &ldquo;${escapeHtml(holder.event_title)}&rdquo;` : ""}:</p>
    ${seriesDatesHtml(rows)}
    <p style="font-size:14px;color:#5b5147">
      ${escapeHtml(holder.event_type || "Event")} · ${escapeHtml(holder.guests || "guests TBD")} ·
      Alcohol: ${holder.alcohol ? "Yes" : "No"}${holder.recurring_schedule ? ` · "${escapeHtml(holder.recurring_schedule)}"` : ""}
      ${holder.is_public_event ? " · Wants a public calendar listing" : ""}
    </p>
    ${holder.notes ? `<p style="background:#efe6d6;padding:12px 14px;border-radius:8px;font-size:14px"><em>"${escapeHtml(holder.notes)}"</em></p>` : ""}
    <p><a href="${APP_URL}/admin/requests" style="display:inline-block;background:#1c1815;color:#f7f1e6;text-decoration:none;padding:10px 20px;border-radius:999px;font-weight:600;font-size:14px">Review in admin →</a></p>
  `);
  return sendEmail({ to: requestRecipients(), subject: `New recurring request (${rows.length} sessions) — ${holder.client_name}`, html });
}

// Client: recurring series request received (one email for the whole series).
export function emailClientSeriesReceived(holder, rows) {
  const html = shell(`
    <p>Hi ${firstName(holder.client_name)},</p>
    <p>Thank you for your recurring request to gather with us at The Alley. We&rsquo;ve received all ${rows.length} sessions and <strong>no charge has been made</strong>.</p>
    ${seriesDatesHtml(rows)}
    <p>We&rsquo;ll review your request and get back to you within 24 hours. If it&rsquo;s approved, you&rsquo;ll receive a deposit invoice plus a payment link for your first session; each later session is invoiced a few days before it.</p>
  `);
  return sendEmail({ archive: true, to: holder.client_email, subject: "We received your recurring request — The Alley On Center", html });
}

// Client: recurring series approved — deposit invoice + first (or all) rental
// invoice links. Rental agreement attached.
export function emailClientSeriesApproved(holder, rows) {
  const payable = rows.filter((r) => r.payment_link);
  // Comped series: every session is $0 and the deposit is waived, so there are
  // no invoices to link and nothing further will be billed.
  const comped =
    !holder.deposit_payment_link && !payable.length && rows.every((r) => Number(r.total) === 0);
  const html = shell(`
    <p>Hi ${firstName(holder.client_name)},</p>
    <p>Good news — your recurring booking at The Alley is approved! Here are your ${rows.length} sessions:</p>
    ${seriesDatesHtml(rows)}
    ${comped
      ? `<p>These sessions are on us — there&rsquo;s nothing to pay and no invoice is coming. You&rsquo;re all set.</p>`
      : `<p>To lock everything in, please pay:</p>
    <ul style="font-size:14px;line-height:1.8">
      ${holder.deposit_payment_link ? `<li>One-time cleaning deposit${depositKept(holder) > 0 ? ` (${formatMoney(depositBack(holder))} of it comes back after your last session)` : " (refundable)"} — <a href="${holder.deposit_payment_link}">pay deposit</a></li>` : ""}
      ${payable
        .map((r) => `<li>Session ${r.series_index} (${formatDate(r.date)}) rental — <a href="${r.payment_link}">pay now</a></li>`)
        .join("")}
    </ul>
    <p>${payable.length < rows.length
      ? "We&rsquo;ll email a rental invoice for each remaining session a few days before it."
      : "All sessions are invoiced above."} If you ever cancel a single session, that session&rsquo;s rental is refunded per our policy — your deposit stays put until the series ends.</p>`}
    ${clientPortalHtml(holder.client_email, { lead: "Track every session in one place — which are paid and which are still due:" })}
  `);
  return sendEmail({
    archive: true, to: holder.client_email,
    subject: "Your recurring booking is approved — The Alley On Center",
    html,
    attachments: rentalAgreementAttachment(),
  });
}

// Client: a single recurring session's rental invoice (sent a few days before).
export function emailClientSeriesInvoice(b) {
  const html = shell(`
    <p>Hi ${firstName(b.client_name)},</p>
    <p>Your next session at The Alley is coming up — here&rsquo;s the rental invoice for it.</p>
    ${bookingSummaryHtml(b)}
    <p style="font-size:13px;color:#5b5147">Session ${b.series_index} of ${b.series_total}.</p>
    ${b.payment_link ? `<p><a href="${b.payment_link}" style="display:inline-block;background:#1c1815;color:#f7f1e6;text-decoration:none;padding:10px 20px;border-radius:999px;font-weight:600;font-size:14px">Pay for this session →</a></p>` : ""}
    ${clientPortalHtml(b.client_email, { lead: "Every session in this series, and which are paid:" })}
  `);
  return sendEmail({ archive: true, to: b.client_email, subject: `Rental invoice — ${formatDate(b.date)} at The Alley`, html });
}

// 3 — Client: approved + payment link (rental agreement attached)
export function emailClientApproved(b) {
  const days = process.env.PAYMENT_WINDOW_DAYS || 3;
  const html = shell(`
    <p>Hi ${firstName(b.client_name)},</p>
    <p>Wonderful news — your booking is <strong>approved</strong>! Here are the details:</p>
    ${bookingSummaryHtml(b)}
    <p>To lock in your date, please complete payment using the secure link below.
       Your date is held for <strong>3 days</strong>; if payment isn&rsquo;t received by then, the hold is released.</p>
    ${b.payment_link ? `<p><a href="${b.payment_link}" style="display:inline-block;background:#b08433;color:#fff;text-decoration:none;padding:12px 24px;border-radius:999px;font-weight:600;font-size:15px">Pay &amp; confirm your booking →</a></p>` : ""}
    ${rescheduleLinkHtml(b)}
    <p style="font-size:13px;color:#5b5147">A copy of our rental agreement is attached for your records.</p>
    ${clientPortalHtml(b.client_email, { lead: "See all your bookings with us in one place:" })}
  `);
  return sendEmail({
    archive: true, to: b.client_email,
    subject: "Your booking is approved — payment link inside",
    html,
    attachments: rentalAgreementAttachment(),
  });
}

// 4 — Client: booking confirmed (after payment, or free of charge when comped)
export function emailClientConfirmed(b) {
  const comped = Number(b.total) === 0;
  const html = shell(`
    <p>Hi ${firstName(b.client_name)},</p>
    <p>${comped
      ? "Your booking is <strong>confirmed</strong> — this one&rsquo;s on us, so there&rsquo;s nothing to pay. We can&rsquo;t wait to host you."
      : "Your payment came through and your booking is <strong>confirmed</strong>. We can&rsquo;t wait to host you."}</p>
    ${bookingSummaryHtml(b)}
    ${Number(b.deposit) > 0
      ? depositKept(b) > 0
        ? `<p>Of the ${formatMoney(b.deposit)} cleaning deposit, ${formatMoney(depositBack(b))} comes back within 3 business days after your event, once the space has been checked over. ${formatMoney(depositKept(b))} is kept for cleaning and incidentals.</p>`
        : `<p>The $${Number(b.deposit).toFixed(0)} cleaning deposit is refundable within 3 business days after your event, subject to inspection.</p>`
      : ""}
    ${b.is_public_event ? `<p>Since you&rsquo;d like your event on our public calendar, watch for a separate email with a private link to post your listing.</p>` : ""}
    ${rescheduleLinkHtml(b)}
    <p style="font-size:13px;color:#5b5147">Need to cancel, or change something else? Please contact Chelsea at <a href="mailto:thealleyoncenter@gmail.com">thealleyoncenter@gmail.com</a> or (435) 512-4608. Cancellation and refund terms are detailed in your rental agreement.</p>
    ${clientPortalHtml(b.client_email, { lead: "See all your bookings with us in one place:" })}
  `);
  return sendEmail({
    archive: true, to: b.client_email,
    subject: "You're booked! — The Alley On Center",
    html,
    // A comped booking skips the approval email, which is where the agreement
    // normally rides along — so attach it here instead.
    attachments: comped ? rentalAgreementAttachment() : undefined,
  });
}

/**
 * The client's private "change my date" link, when the booking has a token.
 * Reads the column straight off the row already being passed in, so no template
 * signature has to change.
 */
function rescheduleLinkHtml(b) {
  if (!b?.reschedule_token) return "";
  const days = Number(process.env.RESCHEDULE_NOTICE_DAYS) || 14;
  return `<p style="font-size:13px;color:#5b5147">Need a different day?
    <a href="${APP_URL}/reschedule/${b.reschedule_token}" style="color:#8a6726;font-weight:600">Change my date</a>
    — you can move it yourself up to ${days} days before your event.</p>`;
}

/** "13:00" + 3 → "16:00". */
function addHoursHHMM(hhmm, hours) {
  const [h, m] = String(hhmm || "0:0").split(":").map(Number);
  const t = (h * 60 + (m || 0) + Math.round(Number(hours || 0) * 60)) % 1440;
  return `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
}

// 4c — Client: their booking moved to a new date (or got more or less time)
export function emailClientRescheduled(b, { fromDate, fromStartTime, fromHours = null, movedBy = "us", warnings = [], money = null } = {}) {
  const byClient = movedBy === "you";
  const lengthChanged = fromHours != null && Number(fromHours) !== Number(b.hours);
  const sameDay = fromDate === b.date;
  // "1:00 PM–3:00 PM" when the length matters, else just the start.
  const span = (date, start, hours) =>
    lengthChanged ? `${formatDate(date)}, ${formatTime(start)}–${formatTime(addHoursHHMM(start, hours))}` : `${formatDate(date)} at ${formatTime(start)}`;
  const button = (href, label) =>
    `<p><a href="${href}" style="display:inline-block;background:#b08433;color:#fff;text-decoration:none;padding:12px 24px;border-radius:999px;font-weight:600;font-size:15px">${label}</a></p>`;
  let moneyHtml;
  if (!lengthChanged) {
    moneyHtml = `<p style="font-size:14px">Everything else stays the same — same space, same ${b.hours} hours, same total.
      ${b.payment_status === "paid"
        ? "Your booking is still paid in full; there&rsquo;s nothing more to do."
        : "Your existing invoice and payment link still apply — there&rsquo;s nothing new to pay."}</p>`;
  } else if (money?.kind === "charge") {
    moneyHtml = `<p style="font-size:14px">The extra time comes to <strong>${formatMoney(money.amount)}</strong>. What you&rsquo;ve already paid still counts — this is just the difference.</p>
      ${money.link ? button(money.link, `Pay ${formatMoney(money.amount)} →`) : ""}`;
  } else if (money?.kind === "reissued") {
    moneyHtml = `<p style="font-size:14px">Your new total is <strong>${formatMoney(money.total)}</strong>. We&rsquo;ve replaced your invoice, so please use this link rather than the old one.</p>
      ${money.link ? button(money.link, "Pay &amp; confirm your booking →") : ""}`;
  } else if (money?.kind === "refund") {
    moneyHtml = `<p style="font-size:14px">We&rsquo;ve refunded <strong>${formatMoney(money.amount)}</strong> for the time taken off. It goes back to how you paid and can take a few days to show.</p>`;
  } else {
    moneyHtml = "";
  }
  const html = shell(`
    <p>Hi ${firstName(b.client_name)},</p>
    <p>${byClient
      ? "All set — your booking has been <strong>moved</strong> as requested."
      : lengthChanged
        ? "Just confirming the <strong>new time</strong> for your booking."
        : "Just confirming that your booking has been <strong>moved</strong>."}</p>
    <p style="background:#efe6d6;padding:12px 14px;border-radius:8px;font-size:14px;margin:16px 0">
      <span style="color:#5b5147">Was:</span>
      <s>${span(fromDate, fromStartTime, fromHours)}</s><br/>
      <span style="color:#5b5147">Now:</span>
      <strong>${span(b.date, b.start_time, b.hours)}</strong>
    </p>
    ${bookingSummaryHtml(b)}
    ${moneyHtml}
    ${warnings.includes("public_times_cleared")
      ? `<p style="font-size:13px;color:#9c4a2e">Heads up: the guest arrival time on your public listing didn&rsquo;t fit the new slot, so we cleared it — please set it again on your listing page.</p>`
      : ""}
    ${warnings.includes("listing_moved")
      ? `<p style="font-size:13px;color:#5b5147">Your listing on our public calendar has been updated to the new date.</p>`
      : ""}
    ${rescheduleLinkHtml(b)}
    <p style="font-size:13px;color:#5b5147">Need to cancel instead? Please contact Chelsea at
      <a href="mailto:thealleyoncenter@gmail.com">thealleyoncenter@gmail.com</a> or (435) 512-4608.</p>
  `);
  return sendEmail({
    archive: true, to: b.client_email,
    subject:
      lengthChanged && sameDay
        ? `Your booking on ${formatDateShort(b.date)} now runs ${formatTime(b.start_time)}–${formatTime(addHoursHHMM(b.start_time, b.hours))}${money?.kind === "charge" ? " — payment link inside" : ""}`
        : `Your booking has moved to ${formatDateShort(b.date)} — The Alley On Center`,
    html,
  });
}

// 4d — Owner: a client moved their own booking
export function emailOwnerBookingRescheduled(b, { fromDate, fromStartTime, warnings = [] } = {}) {
  const flags = [];
  if (warnings.includes("hold_rearmed")) flags.push("Their payment window was re-armed.");
  if (warnings.includes("public_times_cleared")) flags.push("Guest-facing times on the public listing were cleared.");
  if (warnings.includes("listing_moved")) flags.push("The public calendar listing moved with it.");
  const html = shell(`
    <p><strong>${escapeHtml(b.client_name)}</strong> moved their own booking.</p>
    <p style="background:#efe6d6;padding:12px 14px;border-radius:8px;font-size:14px;margin:16px 0">
      <span style="color:#5b5147">Was:</span> <s>${formatDate(fromDate)} at ${formatTime(fromStartTime)}</s><br/>
      <span style="color:#5b5147">Now:</span> <strong>${formatDate(b.date)} at ${formatTime(b.start_time)}</strong>
    </p>
    ${bookingSummaryHtml(b)}
    <p style="font-size:14px;color:#5b5147">Status: ${b.status} · Payment: ${b.payment_status}${b.client_phone ? ` · ${escapeHtml(b.client_phone)}` : ""}</p>
    ${flags.length ? `<p style="font-size:13px;color:#5b5147">${flags.join(" ")}</p>` : ""}
    <p><a href="${APP_URL}/admin/bookings?status=all&preset=all&focus=${b.id}&b=${b.id}" style="display:inline-block;background:#1c1815;color:#f7f1e6;text-decoration:none;padding:10px 20px;border-radius:999px;font-weight:600;font-size:14px">Open the booking →</a></p>
  `);
  return sendEmail({
    to: requestRecipients(),
    subject: `Booking moved — ${b.client_name}, ${formatDateShort(fromDate)} → ${formatDateShort(b.date)}`,
    html,
  });
}

// 4e — Client: here's your private link to change your own date
export function emailClientRescheduleLink(b) {
  const days = Number(process.env.RESCHEDULE_NOTICE_DAYS) || 14;
  const html = shell(`
    <p>Hi ${firstName(b.client_name)},</p>
    <p>If you need a different day for your booking, you can pick one yourself using the private link below.</p>
    ${bookingSummaryHtml(b)}
    <p><a href="${APP_URL}/reschedule/${b.reschedule_token}" style="display:inline-block;background:#b08433;color:#fff;text-decoration:none;padding:12px 24px;border-radius:999px;font-weight:600;font-size:15px">Change my date →</a></p>
    <p style="font-size:13px;color:#5b5147">The link works up to ${days} days before your event, and keeps your space,
      length and price exactly as they are. Closer to the date — or to cancel — just give Chelsea a call on (435) 512-4608.</p>
  `);
  return sendEmail({
    archive: true, to: b.client_email,
    subject: "Need a different day? — The Alley On Center",
    html,
  });
}

// 4b — Client: booking cancelled (owner-initiated) + refund summary
export function emailClientCancelled(b) {
  const refund = Number(b.refund_amount) || 0;
  const type = b.refund_type || "none";
  let refundLine;
  if (type === "full") {
    refundLine = `<p>A full refund of <strong>${formatMoney(refund)}</strong> (your rental and the ${formatMoney(b.deposit)} cleaning deposit) has been issued to your original payment method. Please allow a few business days for it to appear.</p>`;
  } else if (type === "deposit_only") {
    refundLine = `<p>Per our cancellation policy (cancellations made within the cutoff before the event), the rental fee is forfeited and ${depositKept(b) > 0 && refund < Number(b.deposit) ? `<strong>${formatMoney(refund)}</strong> of your ${formatMoney(b.deposit)} cleaning deposit has been refunded to your original payment method (${formatMoney(depositKept(b))} goes toward cleaning and incidentals, as in your rental agreement).` : `your <strong>${formatMoney(refund)}</strong> cleaning deposit has been refunded to your original payment method.`} Please allow a few business days for it to appear.</p>`;
  } else {
    refundLine = `<p>No payment had been collected for this reservation, so there is nothing to refund.</p>`;
  }
  const html = shell(`
    <p>Hi ${firstName(b.client_name)},</p>
    <p>This confirms your reservation at The Alley On Center has been <strong>cancelled</strong>.</p>
    ${bookingSummaryHtml(b)}
    ${refundLine}
    <p style="font-size:13px;color:#5b5147">Questions, or want to rebook another date? Just reply to this email or call Chelsea at (435) 512-4608 — we&rsquo;d love to host you another time.</p>
  `);
  return sendEmail({ archive: true, to: b.client_email, subject: "Your reservation has been cancelled — The Alley On Center", html });
}

// Client: an entire recurring series cancelled + combined refund summary.
export function emailClientSeriesCancelled(holder, rows, { rentalRefunded = 0, depositRefunded = 0 } = {}) {
  const total = (Number(rentalRefunded) || 0) + (Number(depositRefunded) || 0);
  const html = shell(`
    <p>Hi ${firstName(holder.client_name)},</p>
    <p>This confirms your recurring booking at The Alley On Center has been <strong>cancelled</strong> — all ${rows.length} sessions:</p>
    ${seriesDatesHtml(rows)}
    ${total > 0
      ? `<p>We&rsquo;ve refunded <strong>${formatMoney(total)}</strong> to your original payment method${rentalRefunded > 0 && depositRefunded > 0 ? ` (${formatMoney(rentalRefunded)} in session rentals + your ${formatMoney(depositRefunded)} deposit)` : ""}. Please allow a few business days for it to appear. Sessions within the cancellation cutoff forfeit their rental per the agreement.</p>`
      : `<p>No payments had been collected, so there is nothing to refund.</p>`}
    <p style="font-size:13px;color:#5b5147">Questions, or want to rebook? Just reply to this email or call Chelsea at (435) 512-4608.</p>
  `);
  return sendEmail({ archive: true, to: holder.client_email, subject: "Your recurring booking has been cancelled — The Alley On Center", html });
}

// 4c — Client: cleaning deposit resolved (refunded in full / partially / withheld)
export function emailClientDepositResolved(b, { refunded = 0, withheld = 0, reason = null } = {}) {
  const deposit = Number(b.deposit) || 0;
  const kept = depositKept(b);
  const extraKept = Math.round((withheld - kept) * 100) / 100;
  let body;
  if (kept > 0 && refunded > 0 && extraKept <= 0) {
    body = `<p>Good news — after a quick inspection, <strong>${formatMoney(refunded)}</strong> of your ${formatMoney(deposit)} cleaning deposit is on its way back to your original payment method. Please allow a few business days for it to appear. As in your rental agreement, ${formatMoney(kept)} of every deposit goes toward cleaning and incidentals.</p>`;
  } else if (kept > 0 && refunded > 0) {
    body = `<p>After inspecting the space, we&rsquo;ve refunded <strong>${formatMoney(refunded)}</strong> of your ${formatMoney(deposit)} cleaning deposit to your original payment method (please allow a few business days). As in your rental agreement, ${formatMoney(kept)} goes toward cleaning and incidentals, and we kept ${formatMoney(extraKept)} more${reason ? ` for: <em>${escapeHtml(reason)}</em>` : ""}.</p>`;
  } else if (refunded >= deposit && deposit > 0) {
    body = `<p>Good news — after a quick inspection, your <strong>${formatMoney(deposit)}</strong> cleaning deposit has been refunded in full to your original payment method. Please allow a few business days for it to appear.</p>`;
  } else if (refunded > 0) {
    body = `<p>After inspecting the space, we&rsquo;ve refunded <strong>${formatMoney(refunded)}</strong> of your ${formatMoney(deposit)} cleaning deposit to your original payment method (please allow a few business days). We kept ${formatMoney(withheld)}${reason ? ` for: <em>${escapeHtml(reason)}</em>` : ""}.</p>`;
  } else {
    body = `<p>After inspecting the space, your ${formatMoney(deposit)} cleaning deposit was withheld${reason ? ` for: <em>${escapeHtml(reason)}</em>` : ""}.</p>`;
  }
  const html = shell(`
    <p>Hi ${firstName(b.client_name)},</p>
    <p>Thanks again for gathering with us at The Alley.</p>
    ${body}
    ${bookingSummaryHtml(b)}
    <p style="font-size:13px;color:#5b5147">Questions about your deposit? Just reply to this email or call (435) 512-4608 — we&rsquo;re happy to talk it through.</p>
  `);
  return sendEmail({
    archive: true, to: b.client_email,
    subject:
      refunded > 0
        ? "Your cleaning deposit has been refunded — The Alley On Center"
        : "About your cleaning deposit — The Alley On Center",
    html,
  });
}

// 5 — Client: request denied. `clientPhrasing` is the gracious, reason-driven
// line (see lib/denial.js). The internal reason is NEVER passed here — the
// client message stays warm and brief regardless of the candid internal note.
export function emailClientDenied(b, clientPhrasing) {
  const reasonLine =
    clientPhrasing ||
    "Unfortunately, we&rsquo;re unable to accommodate this particular request at this time.";
  const html = shell(`
    <p>Hi ${firstName(b.client_name)},</p>
    <p>Thank you for thinking of The Alley for your ${b.event_type ? escapeHtml(b.event_type.toLowerCase()) : "event"}${b.date ? ` on ${formatDate(b.date)}` : ""}.</p>
    <p>${reasonLine}</p>
    <p>We&rsquo;d genuinely love to host you another time — please don&rsquo;t hesitate to reach out about other dates.</p>
  `);
  return sendEmail({ archive: true, to: b.client_email, subject: "About your booking request — The Alley On Center", html });
}

// Client: their payment link, sent on demand. Two openings share one template:
//  - resend  → "here's your link again" (nothing changed)
//  - updated → "we've adjusted your invoice" (price was corrected/reissued)
// Also used by the daily payment-reminder cron (reason: "reminder").
export function emailClientPaymentLink(b, { reason = "resend" } = {}) {
  const intro =
    reason === "updated"
      ? "We&rsquo;ve updated your invoice for the booking below — here are the new details and a fresh payment link."
      : reason === "reminder"
        ? "Just a friendly reminder — your booking below is approved and held for you, but we haven&rsquo;t received payment yet."
        : "As requested, here&rsquo;s the payment link for your booking again.";
  const holdLine =
    b.hold_expires_at && b.status === "held"
      ? `<p style="font-size:13px;color:#5b5147">Your date is held until ${formatDate(venueDayOf(b.hold_expires_at))} — payment secures it.</p>`
      : "";
  const html = shell(`
    <p>Hi ${firstName(b.client_name)},</p>
    <p>${intro}</p>
    ${bookingSummaryHtml(b)}
    ${b.payment_link ? `<p><a href="${b.payment_link}" style="display:inline-block;background:#b08433;color:#fff;text-decoration:none;padding:12px 24px;border-radius:999px;font-weight:600;font-size:15px">Pay &amp; confirm your booking →</a></p>` : ""}
    ${holdLine}
    ${clientPortalHtml(b.client_email, { lead: "See everything you have booked with us, and what&rsquo;s still to pay:" })}
  `);
  return sendEmail({
    archive: true, to: b.client_email,
    subject:
      reason === "updated"
        ? "Your updated invoice — The Alley On Center"
        : "Your payment link — The Alley On Center",
    html,
  });
}

// 6 — Client: hold expired
export function emailClientHoldExpired(b) {
  const html = shell(`
    <p>Hi ${firstName(b.client_name)},</p>
    <p>We held ${spaceName(b.space)} on ${formatDate(b.date)} for you, but we didn&rsquo;t receive payment within the 3-day window, so the hold has been released.</p>
    <p>If you&rsquo;re still interested, we&rsquo;d be happy to set it up again — just submit a new request and we&rsquo;ll get you sorted.</p>
    <p><a href="${APP_URL}/book" style="display:inline-block;background:#1c1815;color:#f7f1e6;text-decoration:none;padding:10px 20px;border-radius:999px;font-weight:600;font-size:14px">Request again →</a></p>
  `);
  return sendEmail({ archive: true, to: b.client_email, subject: "Your hold has expired — The Alley On Center", html });
}

// Owner: a client paid a bill whose date isn't open for them anymore
export function emailOwnerLatePayment(b, { why = "the date isn't open anymore" } = {}) {
  const html = shell(`
    <p><strong>${escapeHtml(b.client_name)}</strong> paid ${formatMoney(b.total)} for a booking that isn&rsquo;t on the calendar anymore, because ${escapeHtml(why)}.</p>
    ${bookingSummaryHtml(b)}
    <p>The booking was <strong>not</strong> put back on the calendar. The money needs to go back to them: open the booking and use <strong>Cancel</strong> with a full refund.</p>
    <p><a href="${APP_URL}/admin/bookings/${b.id}/cancel" style="display:inline-block;background:#1c1815;color:#f7f1e6;text-decoration:none;padding:10px 20px;border-radius:999px;font-weight:600;font-size:14px">Refund this booking &rarr;</a></p>
  `);
  return sendEmail({ to: requestRecipients(), subject: `Refund needed — ${b.client_name} paid for a date that isn't open`, html });
}

// 7 — Host: event listing invite
export function emailHostInvite(b, token) {
  const link = `${APP_URL}/host-listing/${token}`;
  const isSeries = b.series_id && Number(b.series_total) > 1;
  const html = shell(`
    <p>Hi ${firstName(b.client_name)},</p>
    <p>Your booking is confirmed and you told us you&rsquo;d like your class/event listed on The Alley&rsquo;s public calendar — fantastic!</p>
    <p>Use your private link below to post your listing: add a description, photo or flyer, the number of spots, and how attendees should pay you (Venmo, Cash App, pay-at-door — your call). The Alley takes no payment; this is simply free advertising for your event.</p>
    ${
      isSeries
        ? `<p>All ${b.series_total} of your sessions share one listing, so you only fill it in once. If your sessions differ — a course that builds week to week — you can give each date its own title, description, photo, price or number of spots from the same page.</p>`
        : ""
    }
    <p><a href="${link}" style="display:inline-block;background:#b08433;color:#fff;text-decoration:none;padding:12px 24px;border-radius:999px;font-weight:600;font-size:15px">Post your event →</a></p>
    <p style="font-size:13px;color:#5b5147">This link is unique to you — no account needed. Your submission goes to us for a quick review before it goes live.</p>
    ${calendarShareHtml()}
  `);
  return sendEmail({ archive: true, to: b.client_email, subject: "Post your event on The Alley's calendar", html });
}

// Host: reminder that their event is up as a title-only placeholder and still
// needs their details (photo, description, ticket/pay info). Sent from the admin
// Public Events page for a listing the host hasn't filled in yet.
export function emailHostReminder(event) {
  const link = `${APP_URL}/host-listing/${event.host_token}`;
  const name = event.host_name || "there";
  const when = event.date ? ` on ${formatDate(event.date)}` : "";
  const html = shell(`
    <p>Hi ${firstName(name)},</p>
    <p>Your event${event.title ? ` &ldquo;${escapeHtml(event.title)}&rdquo;` : ""}${when} is on The Alley&rsquo;s public calendar — but it&rsquo;s still just a placeholder. Attendees can see the title, but not your photo, description, or how to pay you yet.</p>
    <p>Take a minute to finish it with your private link:</p>
    <p><a href="${link}" style="display:inline-block;background:#b08433;color:#fff;text-decoration:none;padding:12px 24px;border-radius:999px;font-weight:600;font-size:15px">Add your event details →</a></p>
    <p style="font-size:13px;color:#5b5147">This link is unique to you — no account needed.</p>
  `);
  return sendEmail({ archive: true, to: event.host_email, subject: "Finish your event listing — The Alley On Center", html });
}

// 8b — Owner: a host showed or hid their OWN listing.
// Only fires for a host-made change. The owner flipping it from admin doesn't
// email — they're the one who just clicked it, same rule as a rescheduled
// booking (emailOwnerBookingRescheduled).
export function emailOwnerListingVisibility(event, { isPublic }) {
  const title = event.title || "(untitled listing)";
  const when = event.date ? formatDate(event.date) : "no date set";
  const html = shell(`
    <p><strong>${escapeHtml(event.host_name || "A host")}</strong> ${
      isPublic
        ? "put their event back on the public calendar."
        : "took their event off the public calendar."
    }</p>
    <p style="background:#efe6d6;padding:12px 14px;border-radius:8px;font-size:14px;margin:16px 0">
      <strong>${escapeHtml(title)}</strong><br/>
      ${when}${event.space ? ` · ${spaceName(event.space)}` : ""}
    </p>
    <p style="font-size:14px;color:#5b5147">${
      isPublic
        ? "It&rsquo;s showing on the calendar and the events page again."
        : "Their booking is unchanged — the room is still theirs, and nothing they wrote has been deleted. Only the public listing is hidden, and either of you can put it back."
    }</p>
    <p><a href="${APP_URL}/admin/events?ev=${event.id}" style="display:inline-block;background:#1c1815;color:#f7f1e6;text-decoration:none;padding:10px 20px;border-radius:999px;font-weight:600;font-size:14px">Open the listing →</a></p>
  `);
  return sendEmail({
    to: requestRecipients(),
    subject: isPublic
      ? `Back on the calendar — ${title}`
      : `Taken off the calendar — ${title}`,
    html,
  });
}

// 12 — Client: one-off announcement that the bookings dashboard now exists.
// Sent by the owner from admin, once per address (see lib/announce.js). It's a
// relationship email to people who have actually booked with us, so it says so
// at the bottom rather than pretending to be transactional.
export function emailClientPortalAnnouncement({ email, name, token }) {
  const link = `${APP_URL}/my-bookings/${token}`;
  const html = shell(`
    <p>Hi ${firstName(name || "there")},</p>
    <p>A small thing that we hope makes booking with us easier: you now have your
      own page at The Alley, showing everything you&rsquo;ve booked and where each
      one stands.</p>

    <p style="background:#efe6d6;padding:14px 16px;border-radius:8px;font-size:14px;margin:18px 0">
      <strong style="color:#1c1815">Before</strong><br/>
      <span style="color:#5b5147">Digging back through old emails to find your invoice,
      your dates, or the link to change them.</span>
      <br/><br/>
      <strong style="color:#1c1815">Now</strong><br/>
      <span style="color:#5b5147">One private link, always up to date — what&rsquo;s
      booked, what&rsquo;s paid, what&rsquo;s still to pay, and a button straight to
      any invoice you still owe.</span>
    </p>

    <p>It&rsquo;s especially handy if you book a run of dates: every session is listed
      with its own paid-or-not, so nothing gets lost in a pile of separate invoices.</p>

    <p><a href="${link}" style="display:inline-block;background:#b08433;color:#fff;text-decoration:none;padding:12px 24px;border-radius:999px;font-weight:600;font-size:15px">Open your bookings →</a></p>
    <p style="font-size:13px;color:#5b5147">The link is yours alone — bookmark it and
      it&rsquo;ll always show your latest. There&rsquo;s no password to remember.</p>

    <p style="margin-top:26px">Thinking about your next one? We&rsquo;d love to have you
      back — the Loft, the Gallery and the Conference Room are all taking dates.</p>
    <p><a href="${APP_URL}/book" style="display:inline-block;background:#1c1815;color:#f7f1e6;text-decoration:none;padding:10px 20px;border-radius:999px;font-weight:600;font-size:14px">Check a date →</a></p>

    <p style="margin-top:24px;padding-top:14px;border-top:1px solid #e4ddd0;font-size:12px;color:#8c8376">
      You&rsquo;re getting this because you&rsquo;ve booked with us at The Alley On Center.
      It&rsquo;s a one-off note about the change — we won&rsquo;t make a habit of it.
      Reply to this email any time and it reaches a real person.
    </p>
  `);
  return sendEmail({
    archive: true, to: email,
    subject: "Your bookings at The Alley, all in one place",
    html,
  });
}

// 13 — Tenant: one-off announcement that they can post their own events.
// Deliberately mirrors the wording of the panel above the form on their listing
// page — if the email and the page describe the boundary differently, the one
// they half-remember is the one that causes a misunderstanding.
export function emailTenantEventsAnnouncement(entry, token) {
  const link = `${APP_URL}/business-listing/${token}/edit#events`;
  // Business names are used whole: firstName() would turn "Aphrodite's Library"
  // into "Aphrodite's", which reads like a typo in a greeting.
  const html = shell(`
    <p>Hi ${escapeHtml(entry.business_name)},</p>
    <p>A new thing on your listing page: you can now put your own events on
      The Alley&rsquo;s public calendar yourself.</p>

    <p style="background:#efe6d6;padding:14px 16px;border-radius:8px;font-size:14px;margin:18px 0">
      <strong style="color:#1c1815">It&rsquo;s a listing, not a booking.</strong><br/>
      <span style="color:#5b5147">Posting puts your event on the public calendar so
      visitors can see what&rsquo;s happening. It doesn&rsquo;t reserve any Alley space, and it
      doesn&rsquo;t stop anyone else booking that day — so it&rsquo;s for things in your
      own space. A book signing or author night, a regular evening you run,
      a late opening, a sale, a guest artist in for the day.</span>
    </p>

    <p><strong>Need a room to yourself?</strong> The Loft and the
      Conference Room are still booked separately — send a
      <a href="${APP_URL}/book">booking request</a> and we&rsquo;ll confirm the space
      is held for you.</p>

    <p>Add what you&rsquo;ve got coming up from your private link:</p>
    <p><a href="${link}" style="display:inline-block;background:#b08433;color:#fff;text-decoration:none;padding:12px 24px;border-radius:999px;font-weight:600;font-size:15px">Post an event →</a></p>
    <p style="font-size:13px;color:#5b5147">Same link you use to edit your directory
      listing — scroll to &ldquo;Your events on The Alley calendar&rdquo;. Add a flyer, a
      description and a link, and edit or remove it any time.</p>

    <p style="margin-top:24px;padding-top:14px;border-top:1px solid #e4ddd0;font-size:12px;color:#8c8376">
      You&rsquo;re getting this because you have a listing in The Alley directory.
      Reply to this email any time and it reaches a real person.
    </p>
  `);
  return sendEmail({
    archive: true, to: entry.contact_email,
    subject: "You can now post your own events at The Alley",
    html,
  });
}

// The private-link invites: an account (same email) gathers the same page, so
// they never have to dig up the link again.
function accountHint(email, what) {
  const href = `${APP_URL}/account/sign-up?email=${encodeURIComponent(email || "")}`;
  return `<p style="font-size:14px;line-height:1.6;background:#f7f1e6;border-radius:12px;padding:14px 16px">
    <strong>Rather not keep track of a link?</strong> <a href="${href}" style="color:#8a6726;font-weight:600">Create an account</a> with this email address and ${what} and a copy of every email we send you are there whenever you sign in. The link keeps working either way.</p>`;
}

// 9 — Tenant: directory self-edit invite
export function emailTenantInvite(entry, token) {
  const link = `${APP_URL}/business-listing/${token}`;
  const html = shell(`
    <p>Hi ${firstName(entry.business_name)},</p>
    <p>Welcome to The Alley! You now have a spot in our public business directory, and you control it.</p>
    <p>Use your private link below to set up your listing: add your description, a photo, your category, and a link to your website or social. Your rent shows there too, with a Pay button, once it’s set up. The link is unique to you — save it and you can come back and edit anytime.</p>
    <p><a href="${link}" style="display:inline-block;background:#b08433;color:#fff;text-decoration:none;padding:12px 24px;border-radius:999px;font-weight:600;font-size:15px">Set up your listing →</a></p>
    <p style="font-size:13px;color:#5b5147">Your changes go live on our directory right away.</p>
    ${accountHint(entry.contact_email, "your listing, your rent")}
    ${calendarShareHtml()}
  `);
  return sendEmail({
    archive: true, to: entry.contact_email,
    subject: "Set up your business listing — The Alley On Center",
    html,
  });
}

// 9b — Exhibitor: their one private link. Their gallery page, and — when we
// sell their art — the Sales & payouts tab on the same link, with the terms to
// agree to there. Composed here so the admin previews it before Send.
export function artistLinkEmail(ex, { link, sells = false, agree = null, account = false, share = null }) {
  const salesTab = `<strong>Sales &amp; payouts</strong> tab`;
  const parts = [
    `<p>Here&rsquo;s your own private link for The Alley. It&rsquo;s where you set up your page on our Exhibitors listing: your bio, a profile photo and photos of your work. Your changes go live right away.</p>`,
  ];
  if (sells) {
    parts.push(`<p>The same link has a ${salesTab}, where you list the art you&rsquo;re bringing in for sale and see what&rsquo;s sold, what you&rsquo;re owed and your payouts. It&rsquo;s all in one place, so this is the only link you need.</p>`);
  }
  if (agree === "first") {
    parts.push(`<p>Before we can sell your art, please read our consignment terms on the ${salesTab} and agree to them. It takes a minute: read them through, type your name and tap <strong>I agree</strong>.</p>`);
  } else if (agree === "share") {
    parts.push(`<p>Your share of each sale has changed to <strong>${escapeHtml(String(share))}%</strong>. Please read the updated terms on the ${salesTab} and agree to them, so you can keep listing art.</p>`);
  } else if (agree === "updated") {
    parts.push(`<p>We&rsquo;ve updated our consignment terms. Please read them on the ${salesTab} and agree, so you can keep listing art.</p>`);
  }
  if (account) {
    const href = `${APP_URL}/account/sign-up?email=${encodeURIComponent(ex.contact_email || "")}`;
    parts.push(`<p>You can also <a href="${href}" style="color:#8a6726;font-weight:600">make an account</a> with this email address (${escapeHtml(ex.contact_email || "")}). It shows everything on this link, plus a copy of every email we send you, whenever you sign in.</p>`);
  }
  const html = shell(`
    <p>Hi ${firstName(ex.name)},</p>
    ${parts.join("\n")}
    <p><a href="${link}" style="display:inline-block;background:#b08433;color:#fff;text-decoration:none;padding:12px 24px;border-radius:999px;font-weight:600;font-size:15px">Open your page →</a></p>
    <p style="font-size:13px;color:#5b5147">That button opens your own page, no password needed. It&rsquo;s just for you, so please don&rsquo;t forward it.</p>
    ${calendarShareHtml()}
  `);
  const subject = agree
    ? agree === "first"
      ? "Your page, and our consignment terms to agree to — The Alley On Center"
      : "Your page, and our updated consignment terms — The Alley On Center"
    : "Your exhibitor page — The Alley On Center";
  return { to: ex.contact_email, subject, html };
}

export function sendArtistLink(ex, opts) {
  return sendEmail({ archive: true, ...artistLinkEmail(ex, opts) });
}

// An artist's consignment agreement is ending. The message is written (and can be
// edited) on the website before it's sent, so it arrives in the sender's own words,
// signed with their name, above the shop's contact details.
export function emailExhibitorReminder({ to, subject, message }) {
  const paragraphs = String(message || "")
    .trim()
    .split(/\n\s*\n/)
    .map((p) => `<p>${escapeHtml(p.trim()).replace(/\n/g, "<br/>")}</p>`)
    .join("");
  const html = `<div style="background:#f7f1e6;padding:32px 0;font-family:Archivo,Helvetica,Arial,sans-serif">
    <div style="max-width:560px;margin:0 auto;background:#fffdf8;border:1px solid #1c181510;border-radius:16px;padding:32px 36px">
      <div style="font-family:Georgia,serif;font-size:20px;font-weight:600;color:#1c1815;border-bottom:1px solid #1c181510;padding-bottom:16px;margin-bottom:24px">
        The Alley <span style="color:#b08433">On Center</span>
      </div>
      <div style="color:#2c2620;font-size:15px;line-height:1.65">${paragraphs}</div>
      <p style="margin-top:20px;color:#5b5147;font-size:14px;line-height:1.6">
        <strong style="color:#1c1815">The Alley On Center</strong><br/>
        <a href="mailto:thealleyoncenter@gmail.com" style="color:#8a6726">thealleyoncenter@gmail.com</a> · (435) 512-4608
      </p>
    </div>
  </div>`;
  return sendEmail({ archive: true, to, subject, html });
}

// Announcement: accounts are here. Two versions — tenants (their business page
// and bills) and everyone else (bookings, listings, consignment). The pictures
// live in /public/email so they load from our own site.
export function accountsAnnouncementHtml({ audience = "others", name = "", has = null, shares = false } = {}) {
  const tenant = audience === "tenants";
  const staff = tenant && shares; // shares the shop's staff: their bill, and who's working
  // Only what this person actually has with us; with nothing known, the
  // general set (bookings and events) for the preview.
  const own = new Set(has && has.length ? has : tenant ? [] : ["bookings", "events"]);
  const img = (file, alt, width) =>
    `<img src="${APP_URL}/email/${file}" alt="${alt}" width="${width}" style="display:block;width:100%;max-width:${width}px;height:auto;border:1px solid #e4ddd0;border-radius:8px">`;
  const row = (title, body, last = false) =>
    `<tr><td style="padding:8px 12px 8px 0;vertical-align:top;width:140px;font-weight:700;color:#1c1815;border-top:1px solid #e4ddd0${last ? ";border-bottom:1px solid #e4ddd0" : ""}">${title}</td><td style="padding:8px 0;border-top:1px solid #e4ddd0${last ? ";border-bottom:1px solid #e4ddd0" : ""};color:#5b5147">${body}</td></tr>`;
  const wanted = [
    tenant && ["Your business", "Update your directory page, add photos, and post the events you run in your own space."],
    tenant && ["Bills", `Your rent with a Pay button${staff ? ", plus your monthly share of the staff cost" : ""} — and a record of what&rsquo;s paid.`],
    staff && ["Who&rsquo;s working", "The shop staff&rsquo;s schedule for this week and next, straight from our schedule, so you always know who&rsquo;s on."],
    own.has("bookings") && ["Room bookings", "Every room you&rsquo;ve reserved and where it stands — pay an invoice, see what&rsquo;s paid, or change a date."],
    own.has("events") && ["Your events", "Post and edit your event listings, add a flyer, and see the moment they&rsquo;re live on our calendar."],
    own.has("exhibitor") && ["Your gallery page", "Your bio, photo and artwork on our Exhibitors page — update them whenever you like."],
    own.has("maker") && ["Consignment", "What&rsquo;s on the shelf, what sold this month, and your payouts."],
    ["Activity", "A record of everything on your account — payments with their receipts, and a copy of every email we send you — so nothing gets lost."],
  ].filter(Boolean);
  const rows = wanted.map(([t, b], i) => row(t, b, i === wanted.length - 1));
  const things = [
    tenant && "your business listing",
    tenant && "your bills",
    staff && "who&rsquo;s working",
    own.has("bookings") && "your bookings",
    own.has("events") && "your events",
    own.has("exhibitor") && "your gallery page",
    own.has("maker") && "your consignment sales",
  ].filter(Boolean);
  // …and the rest of what The Alley offers, for anything they don't do with us yet.
  const more = [
    !own.has("bookings") && ["Book a room", "the Loft or the Conference Room for a class, party or meeting", `${APP_URL}/book`],
    !own.has("events") && ["List your event on our calendar", "with a flyer, times and how people pay you", `${APP_URL}/calendar`],
    !own.has("maker") && ["Sell your work in our shop", "on consignment — we tag it, sell it and pay you monthly", `${APP_URL}/contact`],
    !own.has("exhibitor") && ["Show your art in the gallery", "with your own page, bio and artwork", `${APP_URL}/exhibitors`],
    !tenant && ["Open a shop in the building", "ask us about suites as they come available", `${APP_URL}/directory`],
  ].filter(Boolean);
  const moreHtml = more.length
    ? `<p style="margin:22px 0 8px;font-weight:700;color:#1c1815">More you can do at The Alley</p>
       <ul style="margin:0 0 18px;padding-left:20px;color:#5b5147;font-size:14px;line-height:1.6">${more
         .map(([t, d, href]) => `<li style="margin-bottom:4px"><a href="${href}" style="color:#1c1815;font-weight:600">${t}</a> — ${d}.</li>`)
         .join("")}</ul>
       <p style="margin:0 0 18px;font-size:13px;color:#8c8376">Start any of these and it shows up in your account too.</p>`
    : "";
  const listed = things.length > 1 ? `${things.slice(0, -1).join(", ")} and ${things.at(-1)}` : things[0] || "everything you do with us";
  const greeting = tenant ? escapeHtml(name || "there") : firstName(name || "there");
  return shell(`
    <p>Hi ${greeting},</p>
    <p>We&rsquo;ve just launched something we&rsquo;re really excited about: <strong>your own account on alleyoncenter.com</strong>.
      It&rsquo;s one home base for everything you do at The Alley — ${listed}, and every email we send you, all in one place.</p>
    <div style="margin:22px 0 8px">${img(tenant ? "accounts-tenant-dashboard.jpg" : "accounts-general-dashboard.jpg", "Your Alley account", 528)}</div>
    <p style="margin:0 0 22px;font-size:12px;color:#8c8376;text-align:center">Your dashboard — everything you have with The Alley at a glance.</p>

    <p style="margin:0 0 8px;font-weight:700;color:#1c1815">What&rsquo;s inside</p>
    <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;font-size:14px;line-height:1.55;margin:0 0 20px">${rows.join("")}</table>
    ${moreHtml}

    <p style="margin:0 0 8px;font-weight:700;color:#1c1815">Getting started takes a minute</p>
    <ol style="margin:0 0 18px;padding-left:20px">
      <li style="margin-bottom:6px">Go to <a href="${APP_URL}/account/sign-up" style="color:#8a6a29;font-weight:600">alleyoncenter.com</a> and tap <strong>Log in</strong> at the top.</li>
      <li style="margin-bottom:6px">Choose <strong>Create your account</strong> and use <strong>this email address</strong> — that&rsquo;s how we match up everything that&rsquo;s yours.</li>
      <li>We&rsquo;ll email you a link to confirm. Tap it and you&rsquo;re in. Add a password if you&rsquo;d like, or simply sign in with an emailed link each time.</li>
    </ol>
    <p style="margin:24px 0"><a href="${APP_URL}/account/sign-up" style="display:inline-block;background:#1c1815;color:#f7f1e6;text-decoration:none;padding:13px 26px;border-radius:999px;font-weight:600;font-size:15px">Create your account →</a></p>

    <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;margin:8px 0 6px"><tr>
      <td style="vertical-align:top;width:62%;padding-right:10px">${img("accounts-sign-in.jpg", "Signing in", 320)}</td>
      <td style="vertical-align:top;width:38%">${img(tenant ? "accounts-tenant-phone.jpg" : "accounts-general-phone.jpg", "Your account on a phone", 190)}</td>
    </tr></table>
    <p style="margin:0 0 22px;font-size:12px;color:#8c8376;text-align:center">Sign in with a password or a one-tap email link — and it works beautifully on your phone.</p>

    <p>Any private links we&rsquo;ve sent you keep working — your account simply gathers everything in one place.</p>
    <p>Questions, or something look off? Just reply to this email — we&rsquo;re happy to help.</p>
  `);
}

export function emailAccountsAnnouncement({ email, name, has, shares }, { audience = "others" } = {}) {
  return sendEmail({
    archive: true,
    to: email,
    subject: "Your new Alley account — everything in one place",
    html: accountsAnnouncementHtml({ audience, name, has, shares }),
  });
}

// "1/3" or "100%" — same as shareLabel in lib/money.js (kept here so email.js needs no import from it).
function shareLabelFor(pct) {
  const p = Number(pct) || 0;
  if (Math.abs(p - 100 / 3) < 0.01) return "1/3";
  if (Math.abs(p - 200 / 3) < 0.01) return "2/3";
  return `${+p.toFixed(2)}%`;
}

// A co-payer (Jay) — their share of the month's building bills, with the Square link.
export function emailShareBill({ name, email, amount, fee = 0, payOther = "", items = [], link, label }) {
  const rows = items
    .map(
      (i) => `<tr><td style="padding:4px 8px 4px 0">${escapeHtml(i.name)}</td>
        <td style="padding:4px 8px 4px 0;text-align:right;color:#5b5147">${formatMoney(i.bill)} × ${shareLabelFor(i.pct)}</td>
        <td style="padding:4px 0;text-align:right">${formatMoney(i.share)}</td></tr>`
    )
    .join("");
  const html = shell(`
    <p>Hi ${firstName(name || "there")},</p>
    <p>Here&rsquo;s your share of the building&rsquo;s bills for <strong>${escapeHtml(label)}</strong>: <strong>${formatMoney(amount)}</strong>.</p>
    <table style="width:100%;border-collapse:collapse;font-size:14px;margin:12px 0">${rows}
      <tr><td></td><td style="padding:8px 8px 0 0;text-align:right;font-weight:600">Your share</td><td style="padding:8px 0 0;text-align:right;font-weight:600">${formatMoney(amount)}</td></tr>
    </table>
    ${payOther ? `<p><strong>No fee:</strong> send ${formatMoney(amount)} by ${escapeHtml(payOther)}. We'll mark it paid.</p>` : ""}
    ${link ? `${payOther ? `<p style="margin-bottom:6px"><strong>Or pay by card through Square</strong>${fee ? ` — ${formatMoney(amount + fee)}, which includes Square's ${formatMoney(fee)} card fee` : ""}:</p>` : fee ? `<p style="font-size:14px;color:#5b5147;margin-bottom:6px">By card through Square it's ${formatMoney(amount + fee)}, which includes Square's ${formatMoney(fee)} card fee.</p>` : ""}
    <p><a href="${link}" style="display:inline-block;background:#1c1815;color:#f7f1e6;text-decoration:none;padding:12px 24px;border-radius:999px;font-weight:600;font-size:15px">Pay ${formatMoney(amount + fee)} →</a></p>` : ""}
    <p style="font-size:13px;color:#5b5147">Questions about a bill? Just reply to this email.</p>
  `);
  return sendEmail({ archive: true, to: email, subject: `Your share of ${label}'s utilities: ${formatMoney(amount)}`, html });
}

// Team: an owner invited someone — they choose their own password from the link.
export function emailTeamInvite(user, link, { invitedBy = "" } = {}) {
  const staff = user.role === "staff";
  const html = shell(`
    <p>Hi ${firstName(user.name || user.email)},</p>
    <p>${invitedBy ? `${escapeHtml(invitedBy)} has added you` : "You've been added"} to The Alley On Center's ${staff ? "staff" : "team"} site. Choose a password and you're in:</p>
    <p><a href="${link}" style="display:inline-block;background:#1c1815;color:#f7f1e6;text-decoration:none;padding:12px 24px;border-radius:999px;font-weight:600;font-size:15px">Set your password →</a></p>
    <p style="font-size:13px;color:#5b5147">The link works for 7 days. After that, sign in at ${APP_URL}/admin/login with this email address.</p>
  `);
  return sendEmail({ to: user.email, subject: "You're invited to The Alley On Center", html });
}

// 10 — Admin: password reset link (forgot-password flow)
export function emailPasswordReset(user, link) {
  const html = shell(`
    <p>Hi ${firstName(user.name || user.email)},</p>
    <p>We received a request to reset your password for The Alley admin. Click below to choose a new one — the link is good for one hour.</p>
    <p><a href="${link}" style="display:inline-block;background:#1c1815;color:#f7f1e6;text-decoration:none;padding:12px 24px;border-radius:999px;font-weight:600;font-size:15px">Reset your password →</a></p>
    <p style="font-size:13px;color:#5b5147">If you didn&rsquo;t request this, you can safely ignore this email — your password won&rsquo;t change.</p>
  `);
  return sendEmail({ to: user.email, subject: "Reset your Alley admin password", html });
}

// 8 — Owner: deposit refund reminder (day 1/2/3)
export function emailOwnerDepositReminder(b, dayNumber) {
  const html = shell(`
    <p>Reminder (day ${dayNumber}): a cleaning deposit is awaiting your decision.</p>
    ${bookingSummaryHtml(b)}
    <p><strong>${escapeHtml(b.client_name)}</strong>&rsquo;s event has passed. Please inspect the space, then refund or withhold the
       $${Number(b.deposit).toFixed(0)} deposit.</p>
    <p><a href="${APP_URL}/admin/deposits" style="display:inline-block;background:#1c1815;color:#f7f1e6;text-decoration:none;padding:10px 20px;border-radius:999px;font-weight:600;font-size:14px">Resolve deposit →</a></p>
  `);
  return sendEmail({ to: requestRecipients(), subject: `Deposit reminder (day ${dayNumber}) — ${b.client_name}`, html });
}

// 9 — Owner: pending booking requests still awaiting review (daily nudge)
export function emailOwnerPendingRequests(items = [], count = items.length) {
  const noun = count === 1 ? "request" : "requests";
  const rows = items
    .map((it) => {
      const when =
        it.kind === "series"
          ? `${formatDateShort(it.date)} +${it.sessions - 1} more`
          : formatDateShort(it.date);
      return `<tr>
        <td style="padding:6px 0;color:#1c1815;font-weight:600">${escapeHtml(it.name)}</td>
        <td style="padding:6px 0;text-align:right;color:#5b5147">${spaceName(it.space)} · ${when}</td>
      </tr>`;
    })
    .join("");
  const html = shell(`
    <p>Just a heads-up — you have <strong>${count} booking ${noun}</strong> still waiting for your review.</p>
    <table style="width:100%;border-collapse:collapse;margin:16px 0;font-size:14px">${rows}</table>
    <p>Approving sends the client their invoice; denying lets them know. Nothing goes out until you act.</p>
    <p><a href="${APP_URL}/admin/requests" style="display:inline-block;background:#1c1815;color:#f7f1e6;text-decoration:none;padding:10px 20px;border-radius:999px;font-weight:600;font-size:14px">Review in admin →</a></p>
  `);
  return sendEmail({
    to: requestRecipients(),
    subject:
      count === 1
        ? "1 booking request still needs your review"
        : `${count} booking requests still need your review`,
    html,
  });
}

// Team: consignment agreements ending soon whose reminder hasn't gone out yet.
// Each line links to the pre-written email, ready to read over and send.
export function emailTeamAgreementReminders(items = []) {
  const rows = items
    .map(
      (r) => `<tr>
        <td style="padding:8px 0;color:#1c1815;font-weight:600">${escapeHtml(r.name)}<br/>
          <span style="font-weight:400;color:#5b5147;font-size:13px">Ends ${formatDate(r.endsOn)} · ${escapeHtml(r.label)}</span></td>
        <td style="padding:8px 0;text-align:right"><a href="${APP_URL}/admin/agreements/${r.party}/${r.id}?kind=${r.kind}" style="color:#8a6726;font-weight:600">Send it →</a></td>
      </tr>`
    )
    .join("");
  const html = shell(`
    <p>${items.length === 1 ? "A consignment agreement is" : `${items.length} consignment agreements are`} ending soon, and the reminder hasn't gone out yet.</p>
    <table style="width:100%;border-collapse:collapse;margin:16px 0;font-size:14px">${rows}</table>
    <p>Each reminder is already written. Open it, read it over, change anything you like and press Send. Already told them in person? Mark it done there.</p>
  `);
  return sendEmail({
    to: reminderRecipients(),
    subject: items.length === 1 ? `Send ${items[0].name} their agreement reminder` : `${items.length} agreement reminders to send`,
    html,
  });
}

// 10 — Owner: what's happening in the building, a couple of days out and again
// on the morning of. Covers PRIVATE bookings too — the whole point is that a
// booking with no public listing was previously invisible unless you went
// looking for it.
export function emailOwnerUpcomingEvents(items = [], { window = "lead", date } = {}) {
  const today = window === "today";
  const count = items.length;
  const noun = count === 1 ? "thing" : "things";

  const rows = items
    .map((it) => {
      const when = it.startTime
        ? formatTime(it.startTime) + (it.hours ? ` · ${it.hours} hr` : "")
        : "Time TBD";
      const who = escapeHtml(it.title || it.name);
      const sub = it.title && it.name !== it.title ? ` · ${escapeHtml(it.name)}` : "";
      const tag = it.isPublic
        ? `<span style="color:#4a7c4e">On the public calendar</span>`
        : `<span style="color:#9c4a2e;font-weight:600">Private booking</span>`;
      // The phone number is the thing you actually need when something's off.
      const contact = it.phone ? ` · <a href="tel:${escapeHtml(it.phone)}" style="color:#8a6726">${escapeHtml(it.phone)}</a>` : "";
      return `<tr>
        <td style="padding:10px 0;border-top:1px solid #1c181510">
          <div style="color:#1c1815;font-weight:600">${who}${sub}</div>
          <div style="font-size:13px;color:#5b5147">${it.spaceLabel} · ${when}</div>
          <div style="font-size:12px;color:#5b5147;margin-top:2px">${tag}${contact}</div>
        </td>
      </tr>`;
    })
    .join("");

  const html = shell(`
    <p>${today
      ? `Here&rsquo;s what&rsquo;s on at The Alley <strong>today</strong> — ${count} ${noun}.`
      : `A heads-up: <strong>${count} ${noun}</strong> ${count === 1 ? "is" : "are"} happening on <strong>${formatDate(date)}</strong>.`}</p>
    <table style="width:100%;border-collapse:collapse;margin:12px 0 18px;font-size:14px">${rows}</table>
    <p style="font-size:13px;color:#5b5147">Anything marked <strong>Private booking</strong> isn&rsquo;t on the public
       calendar — it only shows here and in admin.</p>
    <p><a href="${APP_URL}/admin/calendar" style="display:inline-block;background:#1c1815;color:#f7f1e6;text-decoration:none;padding:10px 20px;border-radius:999px;font-weight:600;font-size:14px">Open the calendar →</a></p>
  `);

  return sendEmail({
    to: reminderRecipients(),
    subject: today
      ? `Today at The Alley — ${count} ${noun}`
      : `Coming up ${formatDateShort(date)} — ${count} ${noun}`,
    html,
  });
}

/** The first word of a name, HTML-escaped — it only ever goes into email bodies. */
function firstName(name = "") {
  return escapeHtml(String(name || "").trim().split(/\s+/)[0] || "there");
}

// ---------------------------------------------------------------------------
// Accounts (makers, renters, hosts, tenants, exhibitors)
// ---------------------------------------------------------------------------

const BUTTON = "display:inline-block;background:#1c1815;color:#f7f1e6;text-decoration:none;padding:12px 24px;border-radius:999px;font-weight:600;font-size:15px";

/**
 * A one-time sign-in link — for "email me a link", a new sign-up (it also
 * proves the address), and a sign-up attempt on an address that already has
 * an account (so the form never reveals who has one).
 */
export function emailAccountSignIn({ email, name }, link, { reason = "signin" } = {}) {
  const lead =
    reason === "new"
      ? "Welcome! Tap below to confirm this is your email and finish setting up your account."
      : reason === "exists"
        ? "Someone (hopefully you) tried to make a new account with this email — but you already have one. Tap below to sign in."
        : "Here's your sign-in link.";
  const html = shell(`
    <p>Hi ${firstName(name || "")},</p>
    <p>${lead} It works once and is good for 30 minutes.</p>
    <p><a href="${link}" style="${BUTTON}">Sign in to The Alley →</a></p>
    <p style="font-size:13px;color:#5b5147">Your account has your bookings, event listings, consignment sales and a copy of every email we've sent you, all in one place. If you didn&rsquo;t ask for this, you can ignore it.</p>
  `);
  return sendEmail({ to: email, subject: reason === "new" ? "Confirm your email — The Alley On Center" : "Your sign-in link — The Alley On Center", html });
}

export function emailAccountReset({ email, name }, link) {
  const html = shell(`
    <p>Hi ${firstName(name || "")},</p>
    <p>Tap below to choose a new password for your Alley account. The link works once and is good for 30 minutes.</p>
    <p><a href="${link}" style="${BUTTON}">Choose a new password →</a></p>
    <p style="font-size:13px;color:#5b5147">If you didn&rsquo;t ask for this, ignore it — your password won&rsquo;t change.</p>
  `);
  return sendEmail({ to: email, subject: "Reset your password — The Alley On Center", html });
}

/**
 * A maker's payout statement. Always goes in their account inbox; emailed too
 * only when whoever recorded the payout ticked "email it".
 */
/**
 * A nudge to a maker or artist: make their account, and/or read and agree to
 * the terms (new, updated, or with a new share). Composed here so the admin
 * can preview exactly what goes out before anyone presses Send.
 */
export function makerReminderEmail(v, { link, artist = false, agree = null, account = false, intro = false }) {
  const what = artist ? "your art sales" : "your consignment";
  const parts = [];
  if (intro) {
    parts.push(
      artist
        ? `<p>Here&rsquo;s your own page for your art sales at The Alley. It shows what&rsquo;s sold and what you&rsquo;re owed, and your payouts.</p>`
        : `<p>Here&rsquo;s your own page for your consignment at The Alley. Use it to list what you&rsquo;re bringing in before a drop-off, and to see what&rsquo;s sold, what you&rsquo;re owed and your payouts.</p>`
    );
  }
  if (agree === "first") {
    parts.push(`<p>Before your next drop-off, please read our consignment terms and agree to them on ${what} page. It takes a minute: read them through, type your name and tap <strong>I agree</strong>.</p>`);
  } else if (agree === "share") {
    parts.push(`<p>Your share of each sale has changed to <strong>${escapeHtml(String(v.share))}%</strong>. Please read the updated terms on ${what} page and agree to them, so you can keep listing drop-offs.</p>`);
  } else if (agree === "updated") {
    parts.push(`<p>We&rsquo;ve updated our consignment terms. Please read them on ${what} page and agree, so you can keep listing drop-offs.</p>`);
  }
  if (account) {
    const href = `${APP_URL}/account/sign-up?email=${encodeURIComponent(v.email || "")}`;
    parts.push(`<p>You can also <a href="${href}" style="color:#8a6726;font-weight:600">make an account</a> with this email address (${escapeHtml(v.email || "")}). It shows your sales, payouts and a copy of every email we send you whenever you sign in, so there&rsquo;s no link to keep track of.</p>`);
  }
  const subject =
    intro && !agree
      ? `Your ${artist ? "art sales" : "consignment"} page — The Alley On Center`
      : agree && account
      ? "Please agree to our terms, and make your account — The Alley On Center"
      : agree
        ? agree === "first"
          ? "Please read and agree to our consignment terms — The Alley On Center"
          : "Our consignment terms have changed — The Alley On Center"
        : "Make your account with The Alley On Center";
  const html = shell(`
    <p>Hi ${firstName(v.contact_name || v.name)},</p>
    ${parts.join("\n")}
    <p><a href="${link}" style="display:inline-block;background:#b08433;color:#fff;text-decoration:none;padding:12px 24px;border-radius:999px;font-weight:600;font-size:15px">${agree ? "Read and agree →" : "Open your page →"}</a></p>
    <p style="font-size:13px;color:#5b5147">That button opens your own page, no password needed. It&rsquo;s just for you, so please don&rsquo;t forward it.</p>
  `);
  return { to: v.email, subject, html };
}

export function sendMakerReminder(v, opts) {
  const m = makerReminderEmail(v, opts);
  return sendEmail({ archive: true, ...m });
}

export function makerPayoutStatement(vendor, payout, lines, { email = false } = {}) {
  const rows = lines
    .map(
      (l) => `<tr>
        <td style="padding:4px 8px 4px 0;color:#5b5147">${formatDateShort(l.sold_at.slice(0, 10))}</td>
        <td style="padding:4px 8px 4px 0">${escapeHtml(l.name)}${l.qty < 0 ? " (return)" : ""}</td>
        <td style="padding:4px 0;text-align:right">${formatMoney(l.share)}</td>
      </tr>`
    )
    .join("");
  const html = shell(`
    <p>Hi ${firstName(vendor.contact_name || vendor.name)},</p>
    <p>We've paid you <strong>${formatMoney(payout.amount)}</strong> for your sales through ${formatDate(payout.through)}${payout.method ? ` by ${escapeHtml(payout.method)}` : ""}${payout.reference ? ` (ref. ${escapeHtml(payout.reference)})` : ""}.</p>
    <table style="width:100%;border-collapse:collapse;font-size:14px;margin:12px 0">${rows}
      <tr><td></td><td style="padding:8px 8px 0 0;font-weight:600">Your share</td><td style="padding:8px 0 0;text-align:right;font-weight:600">${formatMoney(payout.amount)}</td></tr>
    </table>
    <p style="font-size:13px;color:#5b5147">Sales total ${formatMoney(payout.sales_total)} before sales tax. Thank you for being part of the shop!</p>
  `);
  const subject = `Your payout — ${formatMoney(payout.amount)} for sales through ${formatDateShort(payout.through)}`;
  if (!vendor.email) return Promise.resolve({ mode: "none", ok: false, id: null });
  if (email) return sendEmail({ archive: true, to: vendor.email, subject, html });
  postToInbox({ to: vendor.email, subject, html });
  return Promise.resolve({ mode: "inbox", ok: true, id: null });
}

// Bookkeeper: last month's shared staff cost is built and waiting to be sent.
export function emailStaffCostReady(m, { label, warnings = [] } = {}) {
  const checks = m.detail?.paychecks || [];
  const rows = m.shares
    .map(
      (s) => `<tr><td style="padding:4px 8px 4px 0">${escapeHtml(s.name)}${s.directory_id == null ? " <span style=\"color:#8c8376\">(not billed)</span>" : ""}</td>
        <td style="padding:4px 0;text-align:right">${formatMoney(s.amount)}</td></tr>`
    )
    .join("");
  const html = shell(`
    <p>${escapeHtml(label)}'s shared staff cost is ready for you to check: <strong>${formatMoney(m.total)}</strong>
      (${m.hours} hours${m.ot_hours ? `, ${m.ot_hours} of them overtime` : ""}).</p>
    ${checks.length ? `<p style="font-size:14px;color:#5b5147">It's the payroll paid in ${escapeHtml(label.split(" ")[0])}: ${paycheckList(checks)}.</p>` : ""}
    <table style="width:100%;border-collapse:collapse;font-size:14px;margin:12px 0">${rows}</table>
    ${warnings.length ? `<p style="background:#efe6d6;padding:12px 14px;border-radius:8px;font-size:14px">${warnings.map(escapeHtml).join("<br/>")}</p>` : ""}
    <p>Nothing has gone to the tenants yet. Compare it with Square Payroll, fix anything that's off, then press Send.</p>
    <p><a href="${APP_URL}/admin/staff-costs?month=${m.month}" style="display:inline-block;background:#1c1815;color:#f7f1e6;text-decoration:none;padding:10px 20px;border-radius:999px;font-weight:600;font-size:14px">Review and send →</a></p>
  `);
  return sendEmail({ to: notifyList("staff_cost_notify"), subject: `Shared staff cost for ${label} — ready to send`, html });
}

/** "the paychecks of Nov 13 (work Oct 25–Nov 7) and Nov 27 (work Nov 8–21)" */
function paycheckList(checks) {
  const md = (ymd) => new Date(`${ymd}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric" });
  const one = (c) => `${md(c.payday)} (work ${md(c.start)}–${c.start.slice(0, 7) === c.end.slice(0, 7) ? Number(c.end.slice(8)) : md(c.end)})`;
  const all = checks.map(one);
  return all.length > 1 ? `the paychecks of ${all.slice(0, -1).join(", ")} and ${all[all.length - 1]}` : `the paycheck of ${all[0]}`;
}

// Tenant: their share of last month's staff cost, with the Square link to pay
// (Square's card fee added) and, when set, a fee-free way to pay instead, plus
// the month's note to tenants if there is one. Built separately from sending
// so the admin page can preview exactly what goes out.
export function tenantStaffShareEmail(share, { label, total, parties, paychecks = [], payOther = "", note = "", hours = 0, people = 0 }) {
  const fee = Number(share.square_fee || 0);
  const html = shell(`
    <p>Hi ${escapeHtml(share.name)},</p>
    <p>Here's your share of the shop staff's cost for <strong>${escapeHtml(label)}</strong>: <strong>${formatMoney(share.amount)}</strong>.</p>
    ${String(note || "").trim() ? `<div style="margin:0 0 16px;padding:12px 16px;background:#f7f1e6;border-radius:10px;font-size:15px;line-height:1.6">${escapeHtml(String(note).trim()).replace(/\n/g, "<br>")}</div>` : ""}
    <p style="font-size:14px;color:#5b5147">The staff cost paid in ${escapeHtml(label.split(" ")[0])}${paychecks.length ? ` — ${paycheckList(paychecks)} —` : ""} came to ${formatMoney(total)} with payroll taxes and fees, split evenly ${parties} ways between the tenants and the shop. It's due now, along with rent.</p>
    ${payOther ? `<p><strong>No fee:</strong> send ${formatMoney(share.amount)} by ${escapeHtml(payOther)}. We'll mark it paid.</p>` : ""}
    ${share.payment_link ? `${payOther ? `<p style="margin-bottom:6px"><strong>Or pay through Square</strong>${fee ? ` — ${formatMoney(share.amount + fee)}, which includes Square's ${formatMoney(fee)} card fee` : ""}:</p>` : fee ? `<p style="font-size:14px;color:#5b5147;margin-bottom:6px">Through Square it's ${formatMoney(share.amount + fee)}, which includes Square's ${formatMoney(fee)} card fee.</p>` : ""}
    <p><a href="${share.payment_link}" style="display:inline-block;background:#1c1815;color:#f7f1e6;text-decoration:none;padding:12px 24px;border-radius:999px;font-weight:600;font-size:15px">Pay ${formatMoney(share.amount + fee)} →</a></p>` : ""}
    <p style="font-size:14px;color:#5b5147;margin-bottom:6px">${hours ? `That's ${Number(hours).toLocaleString("en-US", { maximumFractionDigits: 1 })} staff hours across ${people} ${people === 1 ? "person" : "people"}. ` : ""}Your Alley account shows who worked and for how long, week by week, plus a running estimate of this month's share.</p>
    <p><a href="${APP_URL}/account" style="color:#1c1815;font-weight:600">See the hours and your running total →</a></p>
    <p style="font-size:13px;color:#5b5147">Questions about it? Just reply to this email.</p>
  `);
  return { to: share.email, subject: `Shared staff cost — ${label}: ${formatMoney(share.amount)}`, html };
}

export function emailTenantStaffShare(share, ctx) {
  return sendEmail({ archive: true, ...tenantStaffShareEmail(share, ctx) });
}

function escapeHtml(s = "") {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
