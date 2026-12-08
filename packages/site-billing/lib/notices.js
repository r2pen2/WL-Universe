const catalog = require("./catalog");
const directory = require("./stripe-directory");
const { readState, updateSiteState, computeEntitlement, pauseSchedule, ENTITLEMENTS, WARNING_DAYS } = require("./entitlement");
const { cardUrl } = require("./card-link");
const { sendEmail } = require("./taxReport");
const { getStripe } = require("./stripe-client");
const logger = require("./logger");

// Late-payment notices. Joe approves every email to a client.
//
// When a site's payment fails it enters grace (lib/entitlement.js). Per incident (one pastDueSince) the
// client can get, once each:
//   grace     "your payment didn't go through": the pause date and a card link
//   reminder  2 days before the pause
//   paused    once the site is paused
//   recovered "you're back" when the payment clears, if one of the above went out
// None of these is sent by itself. The scheduled check (after each reconcile) QUEUES a due notice as
// "pending" and emails Joe "[Billing] Approve: ..." once, with a link to billing.joed.dev/admin/notices
// (lib/notices-admin.js), where he approves & sends or skips it. The email is rendered when it's sent, so
// its dates are right then. Joe's own notes ("[Billing] X will be paused on ...", "[Billing] X paused")
// go straight to him.
//
// The enforcer never pauses a client unwarned: the site is paused no earlier than 7 days after the
// "payment failed" email (grace, or the reminder if Joe skipped that) was actually sent, and stopped no
// earlier than 7 days after the paused email (entitlement.pauseSchedule). If Joe skips the warnings, the
// site isn't paused for that incident. Pending notices that become moot (the payment clears, or the site
// is paused while a reminder waits) are dropped automatically.
//
// State: sites[id].notices = { incident, warnedAt, pausedNoticeAt, items: { kind: { status, ... } }, history }
// in state.json; status is pending | sending | sent | skipped | dropped. "sending" is written before an
// email goes out, so a restart never sends it twice. Joe's notes are items too (joeReminder, joePaused).
// SITE_BILLING_READ_ONLY=true (PR previews) and BILLING_NOTICES_ENABLED=false queue, send and record nothing.
//
// Env: SITE_MAIL_API_KEY (required to send), SITE_MAIL_URL, BILLING_NOTICE_MAIL_SITE (site-mail sender for
//      client mail, default "support"; falls back to BILLING_NOTICE_FALLBACK_MAIL_SITE, default "billing",
//      while that profile isn't set up), BILLING_NOTICE_JOE (default joedobbelaar@gmail.com).

const DAY = 24 * 60 * 60 * 1000;
const REMINDER_DAYS_BEFORE_PAUSE = 2;
const TIME_ZONE = "America/New_York";
const CLIENT_KINDS = ["grace", "reminder", "paused", "recovered"];
const WARNING_KINDS = new Set(["grace", "reminder"]);
const TOLD = new Set(["sent", "sending"]);
const HISTORY_INCIDENTS = 5;
const RECENT_DAYS = 45;
const KIND_LABELS = {
  grace: "payment failed",
  reminder: "pause reminder",
  paused: "paused",
  recovered: "you're back",
  joeReminder: "pause coming (to Joe)",
  joePaused: "paused (to Joe)",
};

function settings(env = process.env) {
  return {
    readOnly: env.SITE_BILLING_READ_ONLY === "true",
    enabled: String(env.BILLING_NOTICES_ENABLED ?? "true") !== "false",
    clientProfile: env.BILLING_NOTICE_MAIL_SITE || "support",
    fallbackProfile: env.BILLING_NOTICE_FALLBACK_MAIL_SITE || "billing",
    joe: env.BILLING_NOTICE_JOE || "joedobbelaar@gmail.com",
    publicUrl: (env.SITE_BILLING_PUBLIC_URL || "https://billing.joed.dev").replace(/\/$/, ""),
  };
}

function fail(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

const fmtDate = (ms) =>
  new Date(ms).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: TIME_ZONE });

/** "A", "A and B", "A, B and C". */
function joinNames(names) {
  if (names.length <= 1) return names[0] || "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

const isNotified = (site) => Boolean(site.billingRequired) && !site.exempt && !site.billedWith;
const groupKey = (site) => site.stripeCustomerId || site.id;
const isPaused = (computed) =>
  computed.entitlement === ENTITLEMENTS.SOFT_BLOCKED || computed.entitlement === ENTITLEMENTS.SUSPENDED;

/**
 * What should change for one site at `now`: { incident, reset, queue: [kind], drop: [kind], joe: [kind] }.
 * reset = a new incident: the old record is archived and this one starts empty.
 */
function planSite(entry, now, pol) {
  const computed = computeEntitlement(entry, entry.stripeStatus, now);
  const incident = computed.pastDueSince;
  const rec = entry.notices || null;
  const out = { incident, computed, reset: false, queue: [], drop: [], joe: [] };

  if (!incident) {
    // Back to normal. Anything still waiting about the incident is moot; say "you're back" if we told them.
    if (!rec?.incident) return out;
    const items = rec.items || {};
    out.incident = rec.incident;
    for (const k of ["grace", "reminder", "paused"]) if (items[k]?.status === "pending") out.drop.push(k);
    const told = ["grace", "reminder", "paused"].some((k) => TOLD.has(items[k]?.status));
    if (told && !items.recovered) out.queue.push("recovered");
    return out;
  }

  out.reset = rec?.incident !== incident;
  const items = out.reset ? {} : rec.items || {};
  const st = (k) => items[k]?.status || null;
  const sched = pauseSchedule(out.reset ? {} : entry, incident, pol);
  const paused = isPaused(computed);
  const t = now.getTime();
  const remind = REMINDER_DAYS_BEFORE_PAUSE * DAY;

  if (!items.grace) out.queue.push("grace");
  if (st("reminder") === "pending" && (paused || (sched.pauseAt != null && sched.pauseAt <= t))) out.drop.push("reminder");
  const graceDecided = ["sent", "sending", "skipped"].includes(st("grace"));
  if (!items.reminder && graceDecided && !paused) {
    // Normally 2 days before the pause. If Joe skipped the first email, the reminder is the next chance to
    // warn, at the usual time (and its pause date is still at least 7 days after it's sent).
    const at = (sched.pauseAt ?? sched.normalPauseAt) - remind;
    if (t >= at) out.queue.push("reminder");
  }
  if (paused && !items.paused) out.queue.push("paused");
  if (sched.pauseAt != null && !paused && !items.joeReminder && t >= sched.pauseAt - remind) out.joe.push("joeReminder");
  if (paused && !items.joePaused) out.joe.push("joePaused");
  return out;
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

async function lookupEmail(site, opts) {
  try {
    return await clientEmail(site, opts);
  } catch (error) {
    logger.warn("billing_notice_email_lookup_failed", { site: site.id, error: error.message });
    return null;
  }
}

function siteName(site) {
  const host = (site.hosts || [])[0];
  return host ? `${site.label || site.id} (${host})` : site.label || site.id;
}

/**
 * Dates for an email about `members` ([{ site, entry }]) sent at `now`. A warning that hasn't gone out yet
 * is dated as if it's sent now: the pause is then max(the normal pause, now + 7 days), which is exactly
 * what the enforcer does once it's sent.
 */
function timelineFor(kind, members, now, pol) {
  let pauseAt = 0;
  let stopAt = 0;
  let pastDueSince = Infinity;
  for (const { entry } of members) {
    const rec = entry.notices || {};
    const incident = rec.incident || entry.pastDueSince;
    if (!incident) continue;
    let e = entry;
    if (WARNING_KINDS.has(kind) && !rec.warnedAt) e = { ...entry, notices: { ...rec, incident, warnedAt: now.toISOString() } };
    if (kind === "paused" && !rec.pausedNoticeAt) e = { ...e, notices: { ...e.notices, incident, pausedNoticeAt: now.toISOString() } };
    const s = pauseSchedule(e, incident, pol);
    pastDueSince = Math.min(pastDueSince, Date.parse(incident));
    pauseAt = Math.max(pauseAt, s.pauseAt ?? s.normalPauseAt);
    stopAt = Math.max(stopAt, s.stopAt ?? 0);
  }
  return { pastDueSince: Number.isFinite(pastDueSince) ? pastDueSince : null, pauseAt: pauseAt || null, stopAt: stopAt || null };
}

/** The text of one notice. `sites` are the notified sites plus their riders. */
function buildNotice(kind, { sites, timeline, link, email, contactEmail, publicUrl }) {
  const names = joinNames(sites.map(siteName));
  const plain = joinNames(sites.map((s) => s.label || s.id));
  const one = sites.length === 1;
  const it = one ? "the site" : "the sites";
  const pause = timeline?.pauseAt ? fmtDate(timeline.pauseAt) : "";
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
          `Switched off (compose stopped): ${
            timeline.stopAt ? fmtDate(timeline.stopAt) : `not before ${WARNING_DAYS} days after the client's paused email is sent`
          }`,
          "",
          `Client emails waiting for you: ${publicUrl}/admin/notices`,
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
  const { joeOnly, ...body } = mail;
  const profile = joeOnly ? s.fallbackProfile : s.clientProfile;
  try {
    return await sendEmail({ ...body, site: profile }, { env, fetchImpl });
  } catch (error) {
    if (profile === s.fallbackProfile || !/unknown or unconfigured site/i.test(error.message)) throw error;
    logger.warn("billing_notice_mail_fallback", { profile, fallback: s.fallbackProfile });
    return sendEmail({ ...body, site: s.fallbackProfile }, { env, fetchImpl });
  }
}

/** Update one site's notice record (sync read-modify-write). */
function editRecord(siteId, fn) {
  return updateSiteState(siteId, (entry) => {
    entry.notices = fn(entry.notices || { incident: null, items: {}, history: [] }, entry) || entry.notices;
    return entry;
  });
}

function setItem(siteId, kind, patch) {
  editRecord(siteId, (rec) => ({ ...rec, items: { ...(rec.items || {}), [kind]: { ...(rec.items || {})[kind], ...patch } } }));
}

function removeItem(siteId, kind) {
  editRecord(siteId, (rec) => {
    const items = { ...(rec.items || {}) };
    delete items[kind];
    return { ...rec, items };
  });
}

/** Archive the old incident's record (dropping anything still pending) and start a fresh one. */
function startIncident(rec, incident, now) {
  const history = [...(rec.history || [])];
  if (rec.incident) {
    const items = Object.fromEntries(
      Object.entries(rec.items || {}).map(([k, v]) => [
        k,
        v.status === "pending" ? { ...v, status: "dropped", decidedAt: now.toISOString(), reason: "a new late payment started" } : v,
      ]),
    );
    history.unshift({ incident: rec.incident, warnedAt: rec.warnedAt || null, pausedNoticeAt: rec.pausedNoticeAt || null, items });
  }
  return { incident, warnedAt: null, pausedNoticeAt: null, items: {}, history: history.slice(0, HISTORY_INCIDENTS) };
}

function context({ now = new Date(), env = process.env } = {}) {
  return { s: settings(env), now, pol: catalog.policy(), all: catalog.listSites(), state: readState() };
}

/** Riders billed with any of these sites (named in their parent's email). */
const ridersOf = (all, sites) => all.filter((r) => r.billedWith && sites.some((g) => g.id === r.billedWith));

/** Pending client notices, grouped by kind and Stripe customer: [{ kind, key, members: [{ site, entry, item }] }]. */
function pendingGroups(ctx) {
  const groups = new Map();
  for (const site of ctx.all) {
    if (!isNotified(site)) continue;
    const entry = ctx.state.sites[site.id];
    const items = entry?.notices?.items || {};
    for (const kind of CLIENT_KINDS) {
      const item = items[kind];
      if (item?.status !== "pending") continue;
      const key = `${kind}|${groupKey(site)}`;
      if (!groups.has(key)) groups.set(key, { kind, key, members: [] });
      groups.get(key).members.push({ site, entry, item });
    }
  }
  return [...groups.values()];
}

/** Render a group's email as it would be sent at ctx.now. */
async function renderGroup(group, ctx, { stripe } = {}) {
  const lead = group.members[0].site;
  const sites = group.members.map((m) => m.site);
  const email = (await lookupEmail(lead, { stripe })) || group.members.find((m) => m.item?.to)?.item.to || null;
  const timeline = timelineFor(group.kind, group.members, ctx.now, ctx.pol);
  const content = buildNotice(group.kind, {
    sites: [...sites, ...ridersOf(ctx.all, sites)],
    timeline,
    link: cardUrl(lead.id),
    email,
    contactEmail: ctx.pol.contactEmail,
    publicUrl: ctx.s.publicUrl,
  });
  if (group.kind.startsWith("joe")) return { to: ctx.s.joe, joeOnly: true, ...content, timeline };
  return { to: email, cc: ctx.s.joe, replyTo: ctx.pol.contactEmail, ...content, timeline };
}

function approvalEmail(group, mail, ctx) {
  const plain = joinNames(group.members.map((m) => m.site.label || m.site.id));
  return {
    to: ctx.s.joe,
    joeOnly: true,
    subject: `[Billing] Approve: ${KIND_LABELS[group.kind]} email to ${mail.to || "(no email on file)"} for ${plain}`,
    text: [
      `A "${KIND_LABELS[group.kind]}" email for ${plain} is waiting for you. Nothing goes to the client until you approve it:`,
      `${ctx.s.publicUrl}/admin/notices`,
      "",
      "As it would read if sent now (the dates are worked out again when you send it):",
      "",
      `To: ${mail.to || "(no billing email on file)"}`,
      `Subject: ${mail.subject}`,
      "",
      mail.text,
    ].join("\n"),
  };
}

let lock = Promise.resolve();
/** Run notice changes one at a time (the hourly check and approvals from the page). */
function serial(fn) {
  const run = lock.then(fn, fn);
  lock = run.catch(() => {});
  return run;
}

/**
 * The scheduled check: queue client notices that came due (and email Joe once to approve each), drop moot
 * ones, and send Joe's own notes. With dryRun (or read-only / disabled) it only reports what it would do.
 *
 * @param {object} [opts]
 * @param {Date} [opts.now]
 * @param {boolean} [opts.dryRun]
 * @param {string[]} [opts.skipSites] sites whose Stripe status couldn't be refreshed this round
 * @param {(mail) => Promise} [opts.send] mail sender (tests); default site-mail
 * @param {object} [opts.stripe]
 * @param {object} [opts.env]
 */
function checkNotices(opts = {}) {
  const s = settings(opts.env);
  if (opts.dryRun || s.readOnly || !s.enabled) return runCheck({ ...opts, preview: true });
  return serial(() => runCheck(opts));
}

async function runCheck({ now = new Date(), preview = false, skipSites = [], send, stripe, env = process.env } = {}) {
  let ctx = context({ now, env });
  const { s } = ctx;
  if (!preview && !send && !env.SITE_MAIL_API_KEY) {
    return { ok: false, dryRun: false, skipped: "SITE_MAIL_API_KEY not set", queued: [], dropped: [], sent: [] };
  }
  const sender = send || ((mail) => defaultSend(mail, { env }));

  const plans = [];
  for (const site of ctx.all) {
    if (!isNotified(site) || skipSites.includes(site.id)) continue;
    const entry = ctx.state.sites[site.id];
    if (!entry) continue;
    const plan = planSite(entry, now, ctx.pol);
    if (plan.reset || plan.queue.length || plan.drop.length || plan.joe.length) plans.push({ site, plan });
  }
  const list = (field) => plans.flatMap(({ site, plan }) => plan[field].map((kind) => ({ site: site.id, kind })));
  const queued = list("queue");
  const dropped = list("drop");

  if (preview) {
    const pending = [];
    for (const g of pendingGroups(ctx)) {
      const { timeline, ...mail } = await renderGroup(g, ctx, { stripe });
      pending.push({ kind: g.kind, sites: g.members.map((m) => m.site.id), ...mail });
    }
    const reason = s.readOnly ? "read-only" : !s.enabled ? "disabled" : "preview";
    return { ok: true, dryRun: true, reason, wouldQueue: queued, wouldDrop: dropped, wouldSendJoe: list("joe"), pending };
  }

  // 1. Record new incidents, drop moot notices, queue newly due ones.
  const iso = now.toISOString();
  for (const { site, plan } of plans) {
    const to = plan.queue.length ? await lookupEmail(site, { stripe }) : null;
    editRecord(site.id, (rec) => {
      const next = plan.reset && rec.incident !== plan.incident ? startIncident(rec, plan.incident, now) : rec;
      const items = { ...(next.items || {}) };
      for (const k of plan.drop) {
        if (items[k]?.status === "pending") items[k] = { ...items[k], status: "dropped", decidedAt: iso, reason: "no longer needed" };
      }
      for (const k of plan.queue) if (!items[k]) items[k] = { status: "pending", createdAt: iso, to };
      return { ...next, items };
    });
  }
  for (const q of queued) logger.info("billing_notice_queued", q);
  for (const d of dropped) logger.info("billing_notice_dropped", d);

  // 2. Joe's own notes go straight to him.
  ctx = context({ now, env });
  const sent = [];
  const joeGroups = new Map();
  for (const { site, plan } of plans) {
    for (const kind of plan.joe) {
      const key = `${kind}|${groupKey(site)}`;
      if (!joeGroups.has(key)) joeGroups.set(key, { kind, key, members: [] });
      joeGroups.get(key).members.push({ site, entry: ctx.state.sites[site.id] });
    }
  }
  for (const group of joeGroups.values()) {
    const { timeline, ...mail } = await renderGroup(group, ctx, { stripe });
    const ids = group.members.map((m) => m.site.id);
    for (const id of ids) setItem(id, group.kind, { status: "sending", at: iso });
    try {
      await sender(mail);
      for (const id of ids) setItem(id, group.kind, { status: "sent", sentAt: iso, subject: mail.subject, to: mail.to });
      sent.push({ kind: group.kind, sites: ids, to: mail.to });
    } catch (error) {
      for (const id of ids) removeItem(id, group.kind);
      logger.error("billing_notice_failed", { kind: group.kind, sites: ids, error: error.message });
    }
  }

  // 3. Ask Joe to approve each pending client notice, once.
  ctx = context({ now, env });
  for (const group of pendingGroups(ctx)) {
    if (group.members.every((m) => m.item.approvalMailAt)) continue;
    const { timeline, ...mail } = await renderGroup(group, ctx, { stripe });
    const ids = group.members.map((m) => m.site.id);
    try {
      const ask = approvalEmail(group, mail, ctx);
      await sender(ask);
      for (const id of ids) setItem(id, group.kind, { approvalMailAt: iso });
      sent.push({ kind: "approval", for: group.kind, sites: ids, to: ask.to });
    } catch (error) {
      logger.error("billing_notice_approval_mail_failed", { kind: group.kind, sites: ids, error: error.message });
    }
  }
  return { ok: true, dryRun: false, queued, dropped, sent };
}

/** For the approval page: pending notices rendered now, and recently sent / skipped / dropped ones. */
async function listNotices({ now = new Date(), env = process.env, stripe } = {}) {
  const ctx = context({ now, env });
  const pending = [];
  for (const g of pendingGroups(ctx)) {
    const { timeline, joeOnly, ...mail } = await renderGroup(g, ctx, { stripe });
    pending.push({
      kind: g.kind,
      label: KIND_LABELS[g.kind],
      site: g.members[0].site.id,
      sites: g.members.map((m) => ({ id: m.site.id, label: m.site.label || m.site.id })),
      createdAt: g.members.map((m) => m.item.createdAt).sort()[0],
      pauseAt: WARNING_KINDS.has(g.kind) && timeline.pauseAt ? new Date(timeline.pauseAt).toISOString() : null,
      ...mail,
    });
  }
  const recent = [];
  const since = now.getTime() - RECENT_DAYS * DAY;
  for (const site of ctx.all) {
    const rec = ctx.state.sites[site.id]?.notices;
    if (!rec) continue;
    for (const r of [rec, ...(rec.history || [])]) {
      for (const [kind, item] of Object.entries(r.items || {})) {
        if (item.status === "pending") continue;
        const at = item.sentAt || item.decidedAt || item.at || item.createdAt;
        if (!at || Date.parse(at) < since) continue;
        recent.push({
          site: site.id,
          label: site.label || site.id,
          kind,
          kindLabel: KIND_LABELS[kind] || kind,
          status: item.status,
          at,
          subject: item.subject || null,
          to: item.to || null,
          by: item.decidedBy || null,
          reason: item.reason || null,
        });
      }
    }
  }
  recent.sort((a, b) => b.at.localeCompare(a.at));
  return { ok: true, readOnly: ctx.s.readOnly, enabled: ctx.s.enabled, now: now.toISOString(), pending, recent };
}

/**
 * Approve & send, or skip, a pending client notice. `site` is any site in the group (sites on one Stripe
 * customer share one email). The email is rendered now, so its dates are right when it goes out.
 */
function decide(input = {}, opts = {}) {
  return serial(() => runDecide(input, opts));
}

async function runDecide({ kind, site: siteId, action, by = null } = {}, { now = new Date(), env = process.env, send, stripe } = {}) {
  const s = settings(env);
  if (s.readOnly) throw fail(409, "Read-only: this deployment doesn't send or record notices.");
  if (!CLIENT_KINDS.includes(kind)) throw fail(400, "Unknown notice kind.");
  if (action !== "approve" && action !== "skip") throw fail(400, "action must be approve or skip.");
  const site = catalog.getSite(siteId);
  if (!site || !isNotified(site)) throw fail(404, "Unknown site.");

  const ctx = context({ now, env });
  const group = pendingGroups(ctx).find((g) => g.kind === kind && g.members.some((m) => m.site.id === site.id));
  if (!group) throw fail(404, "Nothing pending for that site.");
  const iso = now.toISOString();
  const ids = group.members.map((m) => m.site.id);

  // Still needed? (The payment may have cleared, or the site been paused, since it was queued.)
  const moot = group.members.filter(({ entry }) => {
    const plan = planSite(entry, now, ctx.pol);
    return plan.reset || plan.drop.includes(kind);
  });
  if (moot.length) {
    for (const { site: m } of moot) setItem(m.id, kind, { status: "dropped", decidedAt: iso, reason: "no longer needed" });
    throw fail(409, "That email isn't needed any more (the payment cleared or the site's state changed), so it was dropped.");
  }

  if (action === "skip") {
    for (const id of ids) setItem(id, kind, { status: "skipped", decidedAt: iso, decidedBy: by });
    logger.info("billing_notice_skipped", { kind, sites: ids, by });
    return { ok: true, action, kind, sites: ids };
  }

  if (!send && !env.SITE_MAIL_API_KEY) throw fail(503, "SITE_MAIL_API_KEY is not configured.");
  const { timeline, joeOnly, ...mail } = await renderGroup(group, ctx, { stripe });
  if (!mail.to) throw fail(409, "No billing email for this site's Stripe customer.");
  for (const id of ids) setItem(id, kind, { status: "sending", at: iso, to: mail.to });
  try {
    await (send || ((m) => defaultSend(m, { env })))(mail);
  } catch (error) {
    for (const id of ids) setItem(id, kind, { status: "pending" });
    logger.error("billing_notice_failed", { kind, sites: ids, error: error.message });
    throw fail(502, `Couldn't send: ${error.message}`);
  }
  for (const id of ids) {
    editRecord(id, (rec) => ({
      ...rec,
      // The enforcer pauses no earlier than 7 days after the first warning, and stops no earlier than 7 days
      // after the paused email (entitlement.pauseSchedule).
      warnedAt: WARNING_KINDS.has(kind) && !rec.warnedAt ? iso : rec.warnedAt || null,
      pausedNoticeAt: kind === "paused" && !rec.pausedNoticeAt ? iso : rec.pausedNoticeAt || null,
      items: {
        ...rec.items,
        [kind]: { ...rec.items[kind], status: "sent", sentAt: iso, decidedAt: iso, decidedBy: by, subject: mail.subject, to: mail.to },
      },
    }));
  }
  // Riders (billedWith) are paused with their parent, so they share its warning: copy the dates the
  // enforcer checks onto them (no emails of their own).
  if (WARNING_KINDS.has(kind) || kind === "paused") {
    for (const rider of ridersOf(ctx.all, group.members.map((m) => m.site))) {
      const incident = readState().sites[rider.id]?.pastDueSince;
      if (!incident) continue;
      editRecord(rider.id, (rec) => {
        const same = rec.incident === incident;
        return {
          ...rec,
          incident,
          items: same ? rec.items || {} : {},
          warnedAt: (same && rec.warnedAt) || (WARNING_KINDS.has(kind) ? iso : null),
          pausedNoticeAt: (same && rec.pausedNoticeAt) || (kind === "paused" ? iso : null),
        };
      });
    }
  }
  logger.info("billing_notice_sent", { kind, sites: ids, by });
  return { ok: true, action, kind, sites: ids, to: mail.to, subject: mail.subject, text: mail.text };
}

module.exports = {
  checkNotices,
  listNotices,
  decide,
  planSite,
  buildNotice,
  clientEmail,
  KIND_LABELS,
  REMINDER_DAYS_BEFORE_PAUSE,
};
