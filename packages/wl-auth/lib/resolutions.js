const logger = require("./logger");
const { buildResolvedEmail, sendClientMail } = require("./notify");
const { REQUESTS_COLLECTION } = require("../routes/changeRequests");

// Tells clients when their change request is done. Every few minutes, look in Plane for change-request tickets
// that moved to a "completed" state (a merged PR, or Joe in Plane), and reply in the request's email thread.
//
// - Only tickets filed through the site have a thread record (routes/changeRequests.js); others are skipped,
//   so tickets from before this existed never email anyone.
// - Waits GRACE_MS after the ticket closes, so a note Joe adds right after closing still makes it in.
// - The email carries Joe's latest Plane comment, leaving out the automatic ones ("Done: merged …" from
//   scripts/plane/close-tickets.mjs, and this watcher's own "Emailed …" note).
// - Claimed in a Firestore transaction before sending, so two hosts running wl-auth can't both send it.
//   Each ticket is emailed once: reopening and closing it again doesn't send another.
//
// Env: CHANGE_REQUEST_RESOLVED_EMAILS=off turns it off.

const LOOKBACK_MS = 14 * 24 * 3600 * 1000; // only tickets completed this recently
const GRACE_MS = 10 * 60 * 1000; // time to add a note for the client after closing
const CLAIM_EXPIRES_MS = 30 * 60 * 1000; // a claim left by a crash mid-send is retried after this
const MAX_ATTEMPTS = 5;
const AUTOMATIC_COMMENT = /^\s*(Done: merged|Emailed )/;

const stripHtml = (html) =>
  String(html || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h\d)>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

/** Joe's latest comment that isn't one of the automatic ones, as { text, html }; null if none. */
function latestNote(comments) {
  const human = (comments || [])
    .map((c) => ({ html: c.comment_html || "", text: c.comment_stripped || stripHtml(c.comment_html), at: c.created_at || "" }))
    .filter((c) => c.text.trim() && !AUTOMATIC_COMMENT.test(c.text))
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const last = human.at(-1);
  return last ? { text: stripHtml(last.html) || last.text, html: last.html } : null;
}

/**
 * @param {object} deps
 * @param {object} deps.plane - createPlaneClient(): listStates, listLabels, listWorkItems, listComments, addComment, getProjectIdentifier
 * @param {(slug: string) => object | null} deps.dbForSite - the site's Firestore, or null if the label isn't a site
 * @param {(mail: object) => Promise<void>} [deps.send] - sends client mail (default: notify.sendClientMail)
 * @param {() => number} [deps.now]
 */
function createResolutionWatcher({ plane, dbForSite, send = (mail) => sendClientMail(mail), now = Date.now }) {
  const settled = new Set(); // tickets already emailed, or with no thread to email
  let running = false;

  async function claim(db, identifier) {
    const ref = db.collection(REQUESTS_COLLECTION).doc(identifier);
    return db.runTransaction(async (tx) => {
      const doc = await tx.get(ref);
      if (!doc.exists) return { status: "none" };
      const data = doc.data();
      if (data.resolvedEmailAt || (data.resolvedEmailAttempts || 0) >= MAX_ATTEMPTS) return { status: "settled" };
      const claimedAt = Date.parse(data.resolvedEmailClaimedAt || "");
      if (Number.isFinite(claimedAt) && now() - claimedAt < CLAIM_EXPIRES_MS) return { status: "busy" };
      tx.update(ref, { resolvedEmailClaimedAt: new Date(now()).toISOString() });
      return { status: "claimed", data, ref };
    });
  }

  async function handle(item, identifier, slug) {
    const db = dbForSite(slug);
    if (!db) return settled.add(identifier);
    const result = await claim(db, identifier);
    if (result.status === "busy") return undefined;
    if (result.status !== "claimed") return settled.add(identifier);

    const { data, ref } = result;
    try {
      const note = latestNote(await plane.listComments(item.id));
      await send({
        to: data.email,
        ...buildResolvedEmail({
          identifier,
          subject: data.subject,
          name: data.name,
          label: data.label || slug,
          description: data.description,
          note,
        }),
      });
      await ref.update({ resolvedEmailAt: new Date(now()).toISOString(), resolvedEmailNote: note ? note.text : "" });
      settled.add(identifier);
      logger.info("change_request_resolved_emailed", { site: slug, ticket: identifier });
      await plane
        .addComment(item.id, `<p>Emailed ${data.email} that this is done${note ? " (with the comment above)" : ""}.</p>`)
        .catch((error) => logger.warn("change_request_resolved_comment_failed", { ticket: identifier, error: error.message }));
    } catch (error) {
      // Not sent: release the claim so a later pass retries, up to MAX_ATTEMPTS.
      logger.error("change_request_resolved_email_failed", { site: slug, ticket: identifier, error: error.message });
      await ref
        .update({ resolvedEmailClaimedAt: null, resolvedEmailAttempts: (data.resolvedEmailAttempts || 0) + 1, resolvedEmailError: error.message.slice(0, 300) })
        .catch(() => {});
    }
  }

  /** One pass. Returns the tickets it looked at closely (for tests and logs). */
  async function tick() {
    if (running) return [];
    running = true;
    try {
      const [states, labels, items, prefix] = await Promise.all([
        plane.listStates(),
        plane.listLabels(),
        plane.listWorkItems(),
        plane.getProjectIdentifier(),
      ]);
      const completed = new Set(states.filter((s) => s.group === "completed").map((s) => s.id));
      const labelName = new Map(labels.map((l) => [l.id, l.name]));
      const checked = [];
      for (const item of items) {
        const identifier = `${prefix}-${item.sequence_id}`;
        if (settled.has(identifier) || !completed.has(item.state)) continue;
        const doneAt = Date.parse(item.completed_at || "");
        if (!Number.isFinite(doneAt) || now() - doneAt > LOOKBACK_MS || now() - doneAt < GRACE_MS) continue;
        const slug = (item.labels || []).map((id) => labelName.get(id)).find((name) => name && dbForSite(name));
        if (!slug) {
          settled.add(identifier);
          continue;
        }
        checked.push(identifier);
        await handle(item, identifier, slug).catch((error) =>
          logger.error("change_request_resolved_check_failed", { ticket: identifier, error: error.message }),
        );
      }
      return checked;
    } catch (error) {
      logger.error("change_request_resolved_poll_failed", { error: error.message });
      return [];
    } finally {
      running = false;
    }
  }

  return { tick, latestNote };
}

/** Start polling (first pass after a short delay so startup isn't slowed). Returns a stop function. */
function startResolutionWatcher(deps, { intervalMs = 2 * 60 * 1000, firstDelayMs = 30 * 1000 } = {}) {
  const watcher = createResolutionWatcher(deps);
  const first = setTimeout(() => watcher.tick(), firstDelayMs);
  const timer = setInterval(() => watcher.tick(), intervalMs);
  logger.info("change_request_resolution_watcher_started", { intervalMs });
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}

module.exports = { createResolutionWatcher, startResolutionWatcher, latestNote, LOOKBACK_MS, GRACE_MS };
