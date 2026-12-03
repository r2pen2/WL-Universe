const logger = require("./logger");

// Change-request emails, sent through site-mail (site-mail.joed.dev).
//
// When a request is filed, the client gets a confirmation with Joe CC'd. That email starts the support thread:
// Joe answers with Reply All, and when the ticket is done (lib/resolutions.js) the client gets a reply in the
// same thread. If the client has no email or the confirmation can't be sent, Joe gets the old internal
// notification instead.
//
// Env: SITE_MAIL_API_KEY (required to send; copied from site-mail.env by the deploy),
//      SITE_MAIL_URL (default https://site-mail.joed.dev),
//      CHANGE_REQUEST_NOTIFY_TO (Joe; CC'd on client mail; default joedobbelaar@gmail.com),
//      CHANGE_REQUEST_REPLY_TO (where client replies go; default CHANGE_REQUEST_NOTIFY_TO),
//      CHANGE_REQUEST_CLIENT_MAIL_SITE (site-mail sender for client mail, default "support" = support@joed.dev),
//      CHANGE_REQUEST_MAIL_SITE (sender for Joe-only mail, and the fallback while "support" isn't set up;
//                                default "billing" = billing@joed.dev).
//
// Subjects always start with "[Change request]" so a Gmail filter can star them.

const SUBJECT_PREFIX = "[Change request]";
const THREAD_DOMAIN = "joed.dev";

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const htmlParagraphs = (text) =>
  String(text)
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br />")}</p>`)
    .join("");

/** The Message-ID of a ticket's first client email; every later email in the thread refers to it. */
function threadIdFor(identifier) {
  return `<change-request-${String(identifier).toLowerCase()}@${THREAD_DOMAIN}>`;
}

/** What clients know the site as: the host they filed from (www. dropped), else its slug. */
function siteLabel(site, pageUrl) {
  try {
    return new URL(pageUrl).hostname.replace(/^www\./, "") || site;
  } catch {
    return site;
  }
}

function firstName(user) {
  const name = String((user && user.name) || "").trim();
  return name ? name.split(/\s+/)[0] : "";
}

function mailSettings(env) {
  const notifyTo = env.CHANGE_REQUEST_NOTIFY_TO || "joedobbelaar@gmail.com";
  return {
    notifyTo,
    replyTo: env.CHANGE_REQUEST_REPLY_TO || notifyTo,
    clientProfile: env.CHANGE_REQUEST_CLIENT_MAIL_SITE || "support",
    internalProfile: env.CHANGE_REQUEST_MAIL_SITE || "billing",
  };
}

/** Joe-only notification (the fallback when the client can't be emailed). Replies go to the requester. */
function buildChangeRequestEmail({ ticket, site, description, user, pageUrl }) {
  const who = user.name ? `${user.name} <${user.email}>` : user.email;
  const subject = `${SUBJECT_PREFIX} ${ticket.identifier} · ${site}`;
  const text = [
    `${who} requested a content change on ${site}.`,
    "",
    description || "(no details)",
    "",
    pageUrl ? `Page: ${pageUrl}` : null,
    `Ticket: ${ticket.identifier} ${ticket.url}`,
  ].filter((l) => l !== null).join("\n");
  const html =
    `<p><b>${escapeHtml(who)}</b> requested a content change on <b>${escapeHtml(site)}</b>.</p>` +
    `<p>${escapeHtml(description || "(no details)").replace(/\n/g, "<br />")}</p>` +
    (pageUrl ? `<p>Page: <a href="${escapeHtml(pageUrl)}">${escapeHtml(pageUrl)}</a></p>` : "") +
    `<p><a href="${escapeHtml(ticket.url)}">Open ${escapeHtml(ticket.identifier)} in Plane</a></p>`;
  return { subject, text, html, replyTo: user.email || undefined };
}

/** The client's confirmation, which starts the thread. */
function buildConfirmationEmail({ ticket, site, description, user, pageUrl }) {
  const label = siteLabel(site, pageUrl);
  const hi = firstName(user) ? `Hi ${firstName(user)},` : "Hi,";
  const subject = `${SUBJECT_PREFIX} ${ticket.identifier} · ${label}`;
  const text = [
    hi,
    "",
    `Thanks, we got your change request for ${label}. It's ticket ${ticket.identifier}.`,
    "We'll email you here when it's done. To add anything, just reply to this email.",
    "",
    "Your request:",
    String(description || "(no details)").split("\n").map((l) => `> ${l}`).join("\n"),
    pageUrl ? `(from ${pageUrl})` : null,
    "",
    "Joe",
  ].filter((l) => l !== null).join("\n");
  const html =
    `<p>${escapeHtml(hi)}</p>` +
    `<p>Thanks, we got your change request for <b>${escapeHtml(label)}</b>. It's ticket <b>${escapeHtml(ticket.identifier)}</b>.</p>` +
    `<p>We'll email you here when it's done. To add anything, just reply to this email.</p>` +
    `<p style="margin-bottom:4px">Your request:</p>` +
    `<blockquote style="margin:0 0 0 8px;padding-left:12px;border-left:3px solid #ccc;color:#444">` +
    `${htmlParagraphs(description || "(no details)")}` +
    (pageUrl ? `<p style="font-size:90%">From <a href="${escapeHtml(pageUrl)}">${escapeHtml(pageUrl)}</a></p>` : "") +
    `</blockquote>` +
    `<p>Joe</p>`;
  return { subject, text, html, messageId: threadIdFor(ticket.identifier) };
}

/**
 * The "it's done" reply in the thread.
 * @param {object} p
 * @param {string} p.identifier - "WL-24"
 * @param {string} p.subject - the confirmation's subject (stored with the request)
 * @param {string} p.name - the requester's name, if known
 * @param {string} p.label - the site as clients know it
 * @param {string} p.description - what they asked for
 * @param {{text: string, html: string} | null} p.note - Joe's latest Plane comment, if there is one
 */
function buildResolvedEmail({ identifier, subject, name, label, description, note }) {
  const hi = firstName({ name }) ? `Hi ${firstName({ name })},` : "Hi,";
  const quoted = String(description || "").trim();
  const text = [
    hi,
    "",
    `${identifier} is done.`,
    note && note.text ? `\n${note.text.trim()}\n` : `The change you asked for is live on ${label}.`,
    "If anything doesn't look right, just reply to this email.",
    "",
    "Joe",
    quoted ? `\nYour request:\n${quoted.split("\n").map((l) => `> ${l}`).join("\n")}` : null,
  ].filter((l) => l !== null).join("\n");
  const html =
    `<p>${escapeHtml(hi)}</p>` +
    `<p><b>${escapeHtml(identifier)}</b> is done.</p>` +
    (note && note.html ? note.html : `<p>The change you asked for is live on <b>${escapeHtml(label)}</b>.</p>`) +
    `<p>If anything doesn't look right, just reply to this email.</p>` +
    `<p>Joe</p>` +
    (quoted
      ? `<p style="margin-bottom:4px;color:#666">Your request:</p>` +
        `<blockquote style="margin:0 0 0 8px;padding-left:12px;border-left:3px solid #ccc;color:#666">${htmlParagraphs(quoted)}</blockquote>`
      : "");
  const threadId = threadIdFor(identifier);
  return {
    subject: /^re:/i.test(subject) ? subject : `Re: ${subject}`,
    text,
    html,
    inReplyTo: threadId,
    references: threadId,
  };
}

async function postToSiteMail(body, { env, fetchImpl }) {
  const url = `${(env.SITE_MAIL_URL || "https://site-mail.joed.dev").replace(/\/$/, "")}/v1/send`;
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.SITE_MAIL_API_KEY}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).slice(0, 200);
    const error = new Error(`site-mail ${res.status} ${detail}`);
    error.unknownProfile = res.status === 400 && /unknown or unconfigured site/i.test(detail);
    throw error;
  }
}

/**
 * Send client mail from the support sender, falling back to the internal sender while the support profile
 * isn't configured in site-mail. Throws when it can't be sent.
 */
async function sendClientMail(mail, { env = process.env, fetchImpl = fetch } = {}) {
  if (!env.SITE_MAIL_API_KEY) throw new Error("SITE_MAIL_API_KEY not set");
  const s = mailSettings(env);
  const body = { cc: s.notifyTo, replyTo: s.replyTo, priority: "normal", ...mail };
  try {
    await postToSiteMail({ ...body, site: s.clientProfile }, { env, fetchImpl });
  } catch (error) {
    if (!error.unknownProfile || s.clientProfile === s.internalProfile) throw error;
    logger.warn("change_request_mail_fallback", { profile: s.clientProfile, fallback: s.internalProfile });
    await postToSiteMail({ ...body, site: s.internalProfile }, { env, fetchImpl });
  }
}

/**
 * Email about a new request: the client's confirmation (Joe CC'd), or Joe alone when that isn't possible.
 * Never throws: a mail problem must not fail the request.
 * @returns {Promise<"client" | "internal" | false>}
 */
async function notifyChangeRequest(details, { env = process.env, fetchImpl = fetch } = {}) {
  const identifier = details.ticket.identifier;
  if (!env.SITE_MAIL_API_KEY) {
    logger.warn("change_request_notify_skipped", { reason: "SITE_MAIL_API_KEY not set", ticket: identifier });
    return false;
  }
  if (details.user && details.user.email) {
    try {
      await sendClientMail({ to: details.user.email, ...buildConfirmationEmail(details) }, { env, fetchImpl });
      logger.info("change_request_confirmed", { ticket: identifier });
      return "client";
    } catch (error) {
      logger.error("change_request_confirm_failed", { ticket: identifier, error: error.message });
    }
  }
  const s = mailSettings(env);
  try {
    await postToSiteMail(
      { site: s.internalProfile, to: s.notifyTo, priority: "high", ...buildChangeRequestEmail(details) },
      { env, fetchImpl },
    );
    logger.info("change_request_notified", { ticket: identifier });
    return "internal";
  } catch (error) {
    logger.error("change_request_notify_failed", { ticket: identifier, error: error.message });
    return false;
  }
}

module.exports = {
  notifyChangeRequest,
  sendClientMail,
  buildChangeRequestEmail,
  buildConfirmationEmail,
  buildResolvedEmail,
  threadIdFor,
  siteLabel,
  SUBJECT_PREFIX,
};
