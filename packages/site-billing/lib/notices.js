const catalog = require("./catalog");
const directory = require("./stripe-directory");
const { readState, updateSiteState, computeEntitlement, ENTITLEMENTS } = require("./entitlement");
const { cardUrl } = require("./card-link");
const { sendEmail } = require("./taxReport");
const { getStripe } = require("./stripe-client");
const logger = require("./logger");

// Late-payment notices.
//
// When a site's payment fails it enters grace (lib/entitlement.js). These emails tell the client, once each
// per incident (one incident = one pastDueSince):
//   grace     right away: the payment didn't go through, the date the site will be paused, a card link
//   reminder  2 days before the pause
//   paused    when the site is paused (soft_blocked; also sent if it's somehow already suspended)
//   recovered "you're back" when the payment clears, if any of the above went out
// and Joe gets his own note 2 days before the pause (joeReminder) and when it's paused (joePaused). Client
// mail is cc'd to Joe. A notice that's no longer useful when it comes due (the grace email when the reminder
// is already due, or both when the site is already paused) is recorded as skipped, not sent late.
//
// Only sites with billingRequired, not exempt and not billedWith another site (riders are named in their
// parent's email) are notified. Sites sharing one Stripe customer get one email between them.
//
// What was sent is recorded in the state file (sites[id].notices = { incident, sent: { kind: { at, status } } }),
// marked "sending" before the mail goes out, so a restart never sends a notice twice. A failed send is
// unmarked and retried on the next check. A new incident (a new pastDueSince) starts a fresh record.
//
// The check runs after each reconcile (hourly, and at startup), so it acts on statuses just read from Stripe.
// SITE_BILLING_READ_ONLY=true (PR previews) and BILLING_NOTICES_ENABLED=false send nothing and write nothing.
//
// Env: SITE_MAIL_API_KEY (required to send), SITE_MAIL_URL, BILLING_NOTICE_MAIL_SITE (site-mail sender for
//      client mail, default "support"; falls back to BILLING_NOTICE_FALLBACK_MAIL_SITE, default "billing",
//      while that profile isn't set up), BILLING_NOTICE_JOE (default joedobbelaar@gmail.com).

const DAY = 24 * 60 * 60 * 1000;
const REMINDER_DAYS_BEFORE_PAUSE = 2;
const TIME_ZONE = "America/New_York";
const CLIENT_KINDS = ["grace", "reminder", "paused"];

function settings(env = process.env) {
  return {
    readOnly: env.SITE_BILLING_READ_ONLY === "true",
    enabled: String(env.BILLING_NOTICES_ENABLED ?? "true") !== "false",
    clientProfile: env.BILLING_NOTICE_MAIL_SITE || "support",
    fallbackProfile: env.BILLING_NOTICE_FALLBACK_MAIL_SITE || "billing",
    joe: env.BILLING_NOTICE_JOE || "joedobbelaar@gmail.com",
  };
}

const fmtDate = (d) =>
  new Date(d).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: TIME_ZONE });

/** "A", "A and B", "A, B and C". */
function joinNames(names) {
  if (names.length <= 1) return names[0] || "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

const isNotified = (site) => Boolean(site.billingRequired) && !site.exempt && !site.billedWith;

function sentKinds(record) {
  return Object.fromEntries(Object.entries(record?.sent || {}).filter(([, v]) => v && v.status !== "skipped"));
}

/**
 * The notices due for one site at `now`, from its state entry: { due: [kind], skip: [kind], incident, timeline }.
 */
function dueForSite(entry, now, policy) {
  const computed = computeEntitlement(entry, entry.stripeStatus, now);
  const record = entry.notices || null;
  const incident = computed.pastDueSince;

  if (!incident) {
    // Back to normal: a "you're back" note if the client heard from us about the last incident.
    if (computed.entitlement !== ENTITLEMENTS.ACTIVE || !record?.incident) return { due: [], skip: [], incident: null };
    const sent = sentKinds(record);
    const toldClient = CLIENT_KINDS.some((k) => sent[k]);
    if (!toldClient || record.sent?.recovered) return { due: [], skip: [], incident: null };
    return { due: ["recovered"], skip: [], incident: record.incident, computed };
  }

  const start = Date.parse(incident);
  const timeline = {
    pastDueSince: new Date(start).toISOString(),
    pauseAt: new Date(start + policy.graceDays * DAY).toISOString(),
    reminderAt: new Date(start + (policy.graceDays - REMINDER_DAYS_BEFORE_PAUSE) * DAY).toISOString(),
    stopAt: new Date(start + policy.hardStopAfterDays * DAY).toISOString(),
  };
  const done = record?.incident === incident ? record.sent || {} : {};
  const has = (k) => Boolean(done[k]);
  const due = [];
  const skip = [];
  const paused = computed.entitlement === ENTITLEMENTS.SOFT_BLOCKED || computed.entitlement === ENTITLEMENTS.SUSPENDED;

  if (paused) {
    for (const k of ["grace", "reminder", "joeReminder"]) if (!has(k)) skip.push(k);
    if (!has("paused")) due.push("paused");
    if (!has("joePaused")) due.push("joePaused");
  } else if (computed.entitlement === ENTITLEMENTS.GRACE) {
    const reminderDue = now.getTime() >= Date.parse(timeline.reminderAt);
    if (!has("grace")) {
      due.push("grace");
      // Sent this late, the grace email (which has the pause date) stands in for the reminder.
      if (reminderDue && !has("reminder")) skip.push("reminder");
    } else if (reminderDue && !has("reminder")) {
      due.push("reminder");
    }
    if (reminderDue && !has("joeReminder")) due.push("joeReminder");
  }
  return { due, skip, incident, timeline, computed };
}

/** The client's billing email: from the catalog/directory if it has one, else from Stripe. */
async function clientEmail(site, { stripe } = {}) {
  const fromCatalog = site.billingEmail || site.customerEmail || site.email;
  if (fromCatalog) return fromCatalog;
  if (!site.stripeCustomerId) return null;
  try {
    const cached = directory.snapshot()?.customers?.[site.stripeCustomerId]?.email;
    if (cached) return cached;
  } catch {
    // fall through to Stripe
  }
  const client = stripe || (process.env.STRIPE_SECRET_KEY ? getStripe() : null);
  if (!client) return null;
  const customer = await client.customers.retrieve(site.stripeCustomerId);
  return (customer && !customer.deleted && customer.email) || null;
}

function siteName(site) {
  const host = (site.hosts || [])[0];
  return host ? `${site.label || site.id} (${host})` : site.label || site.id;
}

/** The text of one notice. `sites` are the notified sites plus their riders. */
function buildNotice(kind, { sites, timeline, link, email, contactEmail }) {
  const names = joinNames(sites.map(siteName));
  const plain = joinNames(sites.map((s) => s.label || s.id));
  const one = sites.length === 1;
  const it = one ? "the site" : "the sites";
  const pause = timeline ? fmtDate(timeline.pauseAt) : "";
  const sign = ["", "Thanks,", "Joe"];
  switch (kind) {
    case "grace":
      return {
        subject: `Your hosting payment for ${plain} didn't go through`,
        text: [
          "Hi,",
          "",
          `The latest hosting payment for ${names} didn't go through. Could you update your card here?`,
          "",
          link,
          "",
          `${one ? "The site stays" : "The sites stay"} up in the meantime. If the payment hasn't gone through by ${pause}, ${it} will be paused until it does.`,
          "",
          "If something's changed or you have any questions, just reply to this email.",
          ...sign,
        ].join("\n"),
      };
    case "reminder":
      return {
        subject: `Reminder: ${plain} will be paused on ${pause}`,
        text: [
          "Hi,",
          "",
          `Just a quick reminder that the hosting payment for ${names} still hasn't gone through. ${one ? "The site" : "The sites"} will be paused on ${pause} unless it's sorted out before then.`,
          "",
          "You can update your card here:",
          link,
          "",
          "If you have any questions, just reply to this email.",
          ...sign,
        ].join("\n"),
      };
    case "paused":
      return {
        subject: `${plain} ${one ? "is" : "are"} paused`,
        text: [
          "Hi,",
          "",
          `Since the hosting payment for ${names} hasn't gone through, ${it} ${one ? "is" : "are"} paused for now. Visitors see a short "paused" page instead.`,
          "",
          `As soon as the payment goes through, ${it} will come back on ${one ? "its" : "their"} own. You can update your card here:`,
          link,
          "",
          "If you have any questions, just reply to this email.",
          ...sign,
        ].join("\n"),
      };
    case "recovered":
      return {
        subject: `Thanks, ${plain} ${one ? "is" : "are"} all set`,
        text: [
          "Hi,",
          "",
          `Your hosting payment for ${names} went through. Thank you! Everything is back to normal, and there's nothing else you need to do.`,
          ...sign,
        ].join("\n"),
      };
    case "joeReminder":
    case "joePaused": {
      const head =
        kind === "joeReminder"
          ? `${plain} will be paused on ${pause} (payment still failing).`
          : `${plain} ${one ? "is" : "are"} paused now (payment still failing).`;
      return {
        subject: kind === "joeReminder" ? `[Billing] ${plain} will be paused on ${pause}` : `[Billing] ${plain} paused`,
        text: [
          head,
          "",
          `Client: ${email || "no billing email on file"}`,
          `Payment failing since: ${fmtDate(timeline.pastDueSince)}`,
          `Paused: ${fmtDate(timeline.pauseAt)}`,
          `Switched off (compose stopped): ${fmtDate(timeline.stopAt)}`,
          `Card link the client got: ${link}`,
          "",
          `Admin: ${(process.env.SITE_BILLING_PUBLIC_URL || "https://billing.joed.dev").replace(/\/$/, "")}/admin`,
          `Questions from the client go to ${contactEmail}.`,
        ].join("\n"),
      };
    }
    default:
      throw new Error(`Unknown notice '${kind}'`);
  }
}

/** Send through site-mail (taxReport's helper), falling back to the billing sender if "support" isn't set up. */
async function defaultSend(mail, { env = process.env, fetchImpl } = {}) {
  const s = settings(env);
  const profile = mail.joeOnly ? s.fallbackProfile : s.clientProfile;
  const { joeOnly, ...body } = mail;
  try {
    return await sendEmail({ ...body, site: profile }, { env, fetchImpl });
  } catch (error) {
    if (profile === s.fallbackProfile || !/unknown or unconfigured site/i.test(error.message)) throw error;
    logger.warn("billing_notice_mail_fallback", { profile, fallback: s.fallbackProfile });
    return sendEmail({ ...body, site: s.fallbackProfile }, { env, fetchImpl });
  }
}

/** Record a notice for a site's incident. status: "sending" | "sent" | "skipped" | null (remove). */
function mark(siteId, incident, kind, status, now) {
  updateSiteState(siteId, (entry) => {
    const record = entry.notices?.incident === incident ? entry.notices : { incident, sent: {} };
    const sent = { ...(record.sent || {}) };
    if (status) sent[kind] = { at: now.toISOString(), status };
    else delete sent[kind];
    entry.notices = { ...record, sent };
    return entry;
  });
}

let inflight = null;

/**
 * Work out (and unless dryRun, send and record) the notices due at `now`.
 * Returns { ok, dryRun, notices: [{ kind, sites, to, cc, subject, text, sent?, error? }], skipped: [...] }.
 *
 * @param {object} [opts]
 * @param {Date} [opts.now]
 * @param {boolean} [opts.dryRun]   only report what would be sent
 * @param {string[]} [opts.skipSites] sites whose Stripe status couldn't be refreshed this round
 * @param {(mail) => Promise} [opts.send] mail sender (tests); default site-mail
 * @param {object} [opts.stripe]
 * @param {object} [opts.env]
 */
async function checkNotices(opts = {}) {
  if (inflight && !opts.dryRun) return inflight;
  const run = runCheck(opts);
  if (opts.dryRun) return run;
  inflight = run;
  try {
    return await run;
  } finally {
    inflight = null;
  }
}

async function runCheck({ now = new Date(), dryRun = false, skipSites = [], send, stripe, env = process.env } = {}) {
  const s = settings(env);
  const preview = dryRun || s.readOnly || !s.enabled;
  if (!preview && !send && !env.SITE_MAIL_API_KEY) {
    return { ok: false, dryRun: false, skipped: "SITE_MAIL_API_KEY not set", notices: [] };
  }
  const sender = send || ((mail) => defaultSend(mail, { env }));
  const policy = catalog.policy();
  const all = catalog.listSites();
  const state = readState();

  // Work out each notified site's due notices, then group sites that share a Stripe customer.
  const groups = new Map();
  const skips = [];
  for (const site of all) {
    if (!isNotified(site) || skipSites.includes(site.id)) continue;
    const entry = state.sites[site.id];
    if (!entry) continue;
    const res = dueForSite(entry, now, policy);
    if (res.skip.length) skips.push({ site: site.id, incident: res.incident, kinds: res.skip });
    for (const kind of res.due) {
      // Sites on one subscription fail together; their pastDueSince can differ by moments.
      const key = `${kind}|${site.stripeCustomerId || site.id}`;
      if (!groups.has(key)) groups.set(key, { kind, timeline: res.timeline, sites: [], incidents: {} });
      groups.get(key).sites.push(site);
      groups.get(key).incidents[site.id] = res.incident;
    }
  }

  const notices = [];
  for (const group of groups.values()) {
    const lead = group.sites[0];
    const riders = all.filter((r) => r.billedWith && group.sites.some((g) => g.id === r.billedWith));
    const named = [...group.sites, ...riders];
    let email = null;
    try {
      email = await clientEmail(lead, { stripe });
    } catch (error) {
      logger.warn("billing_notice_email_lookup_failed", { site: lead.id, error: error.message });
    }
    const joeOnly = group.kind.startsWith("joe");
    const content = buildNotice(group.kind, {
      sites: named,
      timeline: group.timeline,
      link: cardUrl(lead.id),
      email,
      contactEmail: policy.contactEmail,
    });
    const mail = joeOnly
      ? { to: s.joe, joeOnly: true, ...content }
      : { to: email, cc: s.joe, replyTo: policy.contactEmail, ...content };
    notices.push({ kind: group.kind, sites: group.sites.map((x) => x.id), incidents: group.incidents, ...mail });
  }

  if (preview) {
    return { ok: true, dryRun: true, reason: dryRun ? "preview" : s.readOnly ? "read-only" : "disabled", notices, skipped: skips };
  }

  for (const sk of skips) for (const kind of sk.kinds) mark(sk.site, sk.incident, kind, "skipped", now);

  for (const n of notices) {
    if (!n.to) {
      n.error = "no billing email for this site";
      logger.warn("billing_notice_no_email", { kind: n.kind, sites: n.sites });
      continue;
    }
    for (const id of n.sites) mark(id, n.incidents[id], n.kind, "sending", now);
    try {
      const { kind, sites, incidents, error, ...mail } = n;
      await sender(mail);
      for (const id of n.sites) mark(id, n.incidents[id], n.kind, "sent", now);
      n.sent = true;
      logger.info("billing_notice_sent", { kind: n.kind, sites: n.sites });
    } catch (error) {
      for (const id of n.sites) mark(id, n.incidents[id], n.kind, null, now);
      n.error = error.message;
      logger.error("billing_notice_failed", { kind: n.kind, sites: n.sites, error: error.message });
    }
  }
  return { ok: true, dryRun: false, notices, skipped: skips };
}

module.exports = { checkNotices, dueForSite, buildNotice, clientEmail, REMINDER_DAYS_BEFORE_PAUSE };
