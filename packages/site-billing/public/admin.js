// billing.joed.dev/admin (served by packages/site-billing/lib/admin.js). No build step: plain DOM.
"use strict";

const $ = (id) => document.getElementById(id);
let data = { sites: [], subscriptions: [], readOnly: false };

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) node.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) node.append(c.nodeType ? c : String(c));
  return node;
}

function say(text, isError = false, ...nodes) {
  $("message").replaceChildren(text || "", ...nodes);
  $("message").className = isError ? "error" : "";
}

const link = (href, text) => el("a", { href, target: "_blank", rel: "noopener noreferrer" }, text);

async function api(path, body) {
  const res = await fetch(`/admin/api/${path}`, body === undefined
    ? { credentials: "same-origin" }
    : { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  let json;
  try {
    json = await res.json();
  } catch {
    throw new Error(`HTTP ${res.status}`);
  }
  if (!res.ok || json.ok === false) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}

/** Ask the server for the plan, confirm it, then run it for real. */
async function confirmed(path, body) {
  const first = await api(path, body);
  if (!first.needsConfirm) return first;
  const warnings = (first.plan.warnings || []).map((w) => `\n\n⚠ ${w}`).join("");
  if (!window.confirm(`${first.plan.summary}${warnings}\n\nGo ahead?`)) return null;
  return api(path, { ...body, confirm: true });
}

/** Write buttons (data-write) stay disabled on a read-only preview. */
function setButtons(disabled) {
  document.querySelectorAll("button").forEach((b) => {
    b.disabled = disabled || (data.readOnly && b.hasAttribute("data-write"));
  });
}

async function act(fn) {
  setButtons(true);
  try {
    const message = await fn();
    if (Array.isArray(message)) say(...message);
    else if (message) say(message);
    await load();
  } catch (error) {
    say(error.message, true);
  } finally {
    setButtons(false);
  }
}

const date = (unix) => (unix ? new Date(unix * 1000).toISOString().slice(0, 10) : "");
const statusClass = (status) =>
  ["active", "trialing"].includes(status) ? "ok" : ["past_due", "unpaid", "canceled", "incomplete_expired", "paused"].includes(status) ? "bad" : "warn";

function subscriptionSummary(sub) {
  if (!sub) return null;
  return el("div", {},
    el("span", { class: `pill ${statusClass(sub.status)}` }, sub.status), " ",
    sub.amount ? el("span", {}, sub.amount) : null,
    el("div", {}, sub.customer.email || el("span", { class: "muted" }, "(no email)"), sub.customer.name ? el("span", { class: "muted" }, ` · ${sub.customer.name}`) : null),
    sub.cancelAtPeriodEnd ? el("div", { class: "warn" }, `ends ${date(sub.currentPeriodEnd)}`) : null,
    sub.status === "trialing" && sub.trialEnd ? el("div", { class: "muted" }, `billing from ${date(sub.trialEnd)}`) : null,
    !sub.cancelAtPeriodEnd && sub.currentPeriodEnd ? el("div", { class: "muted" }, `period ends ${date(sub.currentPeriodEnd)}`) : null,
    el("div", { class: "muted" }, `${sub.id} · ${sub.customer.id}`));
}

function billingCell(s) {
  const conflicts = s.conflicts.length
    ? el("div", { class: "bad" }, `Also claimed by ${s.conflicts.map((c) => `${c.id} (${c.customer.email || c.customer.id}, ${c.status})`).join(", ")}: unlink or fix in Stripe.`)
    : null;
  switch (s.state) {
    case "rider":
      return el("div", {}, el("span", { class: "pill muted" }, `rider of ${s.billedWith}`),
        s.subscription ? el("div", { class: "muted" }, `${s.subscription.status} · ${s.subscription.customer.email || s.subscription.customer.id}`) : null);
    case "exempt":
      return el("div", {}, el("span", { class: "pill muted" }, "exempt"),
        s.linked ? el("div", { class: "warn" }, `but linked to ${s.subscription.id}: unlink it`) : null, conflicts);
    case "linked":
      return el("div", {}, subscriptionSummary(s.subscription),
        s.riders.length ? el("div", { class: "muted" }, `also pays for ${s.riders.join(", ")}`) : null, conflicts);
    case "fallback":
      return el("div", {},
        el("span", { class: "pill warn" }, "not linked"),
        el("div", {}, s.customer.email || s.customer.id, el("span", { class: "muted" }, " (catalog customer)")),
        s.subscription
          ? el("div", { class: "muted" }, `its subscription: ${s.subscription.id} (${s.subscription.status}${s.subscription.amount ? `, ${s.subscription.amount}` : ""})`)
          : el("div", { class: "muted" }, `no subscription yet: start one ($${s.monthlyUsd}/month)`),
        s.startsAt ? el("div", { class: "muted" }, `no charge before ${s.startsAt.slice(0, 10)}`) : null, conflicts);
    default:
      return el("div", {}, el("span", { class: "pill bad" }, "not signed up"),
        el("div", { class: "muted" }, `start a subscription ($${s.monthlyUsd}/month): it emails the client the first invoice`), conflicts);
  }
}

function row(s) {
  const own = !s.billedWith;
  const entitlementClass = s.entitlement === "active" ? "ok" : s.entitlement === "grace" ? "warn" : "bad";
  const canLink = own && !s.exempt;
  const canUnlink = own && (s.linked || s.conflicts.length > 0);
  return el("tr", {},
    el("td", {}, el("strong", {}, s.label), el("div", { class: "muted" }, s.id)),
    el("td", { class: "hosts" }, s.hosts.filter((h) => !h.startsWith("www.")).join(", ")),
    el("td", {}, billingCell(s)),
    el("td", {},
      s.entitlement ? el("span", { class: `pill ${entitlementClass}` }, s.entitlement) : "",
      s.softBlocked ? el("div", { class: "bad" }, "soft-blocked") : null,
      s.composeDesired === "stopped" ? el("div", { class: "bad" }, "stopped") : null,
      s.pastDueSince ? el("div", { class: "muted" }, `past due since ${s.pastDueSince.slice(0, 10)}`) : null),
    el("td", {},
      s.exempt ? el("span", { class: "muted" }, "exempt") : s.billingRequired ? el("span", { class: "pill warn" }, "enforced") : el("span", { class: "muted" }, "not enforced")),
    el("td", {}, el("div", { class: "actions" },
      canLink ? el("button", { type: "button", "data-write": true, onclick: () => pick(s) }, s.linked ? "Change subscription" : "Link subscription") : null,
      canUnlink ? el("button", { type: "button", "data-write": true, onclick: () => unlink(s) }, "Unlink") : null,
      s.canStart ? el("button", { type: "button", "data-write": true, onclick: () => start(s) }, "Start subscription") : null,
      own && s.customer ? el("button", { type: "button", "data-write": true, onclick: () => portal(s) }, "Open portal") : null)));
}

async function load() {
  data = await api("sites");
  $("who").textContent = data.admin ? `Signed in as ${data.admin}` : "";
  $("refreshed").textContent = [
    data.directoryRefreshedAt ? `Stripe read ${new Date(data.directoryRefreshedAt).toLocaleString()}` : "Stripe not read yet",
    data.stripeMode ? `Stripe ${data.stripeMode}` : "STRIPE_SECRET_KEY not set",
    data.priceConfigured ? null : "shared price not configured",
  ].filter(Boolean).join(" · ");
  $("banner").className = data.readOnly ? "show" : "";
  $("banner").textContent = data.readOnly
    ? "Read-only preview: real Stripe data through a read-only key. Starting, linking, unlinking, the backfill and the portal are off; nothing here can change Stripe."
    : "";
  $("sites").replaceChildren(...data.sites.map(row));
  setButtons(false);
}

function pick(site) {
  const dialog = $("picker");
  $("picker-title").textContent = `Link a Stripe subscription to ${site.label}${site.riders.length ? ` (with ${site.riders.join(", ")})` : ""}`;
  $("picker-filter").value = "";
  const render = () => {
    const q = $("picker-filter").value.trim().toLowerCase();
    const subs = data.subscriptions.filter((s) =>
      !q || [s.id, s.status, s.customer.email, s.customer.name, s.customer.id, ...s.sites].some((v) => String(v || "").toLowerCase().includes(q)));
    $("picker-list").replaceChildren(subs.length
      ? el("table", {},
        el("thead", {}, el("tr", {}, ["Customer", "Status", "Amount", "Period ends", "Linked to", ""].map((h) => el("th", {}, h)))),
        el("tbody", {}, subs.map((s) => el("tr", {},
          el("td", {}, s.customer.name || "", el("div", {}, s.customer.email || el("span", { class: "muted" }, "(no email)")), el("div", { class: "muted" }, s.id)),
          el("td", {}, el("span", { class: `pill ${statusClass(s.status)}` }, s.status), s.cancelAtPeriodEnd ? el("div", { class: "warn" }, "ending") : null),
          el("td", {}, s.amount || ""),
          el("td", {}, date(s.currentPeriodEnd)),
          el("td", {}, s.sites.length ? s.sites.join(", ") : el("span", { class: "muted" }, "nothing")),
          el("td", {}, el("button", {
            type: "button",
            disabled: ["canceled", "incomplete_expired"].includes(s.status),
            onclick: () => {
              dialog.close();
              act(async () => {
                const result = await confirmed("link", { site: site.id, subscription: s.id });
                if (!result) return "Cancelled.";
                if (result.plan?.unchanged) return result.plan.summary;
                return [`${site.label} is now linked to ${result.subscription.id} (${result.subscription.customer.email || result.subscription.customer.id}).`, ...(result.warnings || [])].join("\n");
              });
            },
          }, "Link"))))))
      : el("p", { class: "muted" }, "No subscriptions match. Reconcile to re-read Stripe."));
  };
  $("picker-filter").oninput = render;
  render();
  dialog.showModal();
}

function unlink(site) {
  act(async () => {
    const result = await confirmed("unlink", { site: site.id });
    if (!result) return "Cancelled.";
    if (result.plan?.unchanged) return result.plan.summary;
    return [`${site.label} unlinked from ${result.from.map((s) => s.id).join(", ")}.`, ...(result.warnings || [])].join("\n");
  });
}

/** Start subscription: email -> server plan (customer, price, the exact email) -> confirm -> result links. */
function start(site) {
  const dialog = $("start");
  let body = null;
  $("start-title").textContent = `Start a subscription for ${site.label}${site.riders.length ? ` (with ${site.riders.join(", ")})` : ""}`;
  $("start-email").value = site.customer?.email || "";
  $("start-plan").replaceChildren();
  $("start-confirm").hidden = true;
  $("start-email").oninput = () => {
    $("start-plan").replaceChildren();
    $("start-confirm").hidden = true;
  };
  $("start-preview").onclick = async () => {
    body = { site: site.id, email: $("start-email").value.trim() };
    $("start-preview").disabled = true;
    try {
      const { plan } = await api("start", body);
      $("start-plan").replaceChildren(
        el("p", {}, plan.summary),
        el("dl", {},
          el("dt", {}, "To"), el("dd", {}, plan.mail.to),
          el("dt", {}, "Cc"), el("dd", {}, plan.mail.cc),
          el("dt", {}, "Reply-To"), el("dd", {}, plan.mail.replyTo),
          el("dt", {}, "Subject"), el("dd", {}, plan.mail.subject)),
        el("pre", {}, plan.mail.text));
      $("start-confirm").hidden = false;
    } catch (error) {
      $("start-plan").replaceChildren(el("p", { class: "bad" }, error.message));
    } finally {
      $("start-preview").disabled = false;
    }
  };
  $("start-confirm").onclick = () => {
    dialog.close();
    act(async () => {
      const r = await api("start", { ...body, confirm: true });
      const links = [
        link(r.subscription.dashboardUrl, "Subscription in Stripe"),
        r.invoice ? link(r.invoice.dashboardUrl, "Invoice in Stripe") : null,
        r.invoice?.hostedUrl ? link(r.invoice.hostedUrl, "Client's payment page") : null,
      ].filter(Boolean);
      const text = r.mailError
        ? `${site.label}: subscription ${r.subscription.id} started, but: ${r.mailError}
`
        : `${site.label}: subscription ${r.subscription.id} started. Emailed ${r.mail.to} (Cc ${r.mail.cc}).
`;
      return [text, Boolean(r.mailError), ...links];
    });
  };
  dialog.showModal();
}

function portal(site) {
  if (!window.confirm(`Open the Stripe billing portal as ${site.customer?.email || site.label}'s customer? It creates a short-lived portal session in Stripe.`)) return;
  // Open the tab now, while the click still counts as a user gesture, and point it at Stripe once the
  // session exists.
  const tab = window.open("about:blank", "_blank");
  if (tab) tab.opener = null;
  act(async () => {
    try {
      const result = await api("portal-session", { site: site.id });
      if (tab) tab.location = result.url;
      else window.location = result.url;
      return `Opened the portal for ${site.label}.`;
    } catch (error) {
      if (tab) tab.close();
      throw error;
    }
  });
}

$("reconcile").addEventListener("click", () => act(async () => {
  const result = await api("reconcile", {});
  const errors = result.results.filter((r) => r.error);
  return `Reconciled ${result.results.length} sites with Stripe.${errors.length ? ` Errors: ${errors.map((r) => `${r.id}: ${r.error}`).join("; ")}` : ""}`;
}));

$("backfill").addEventListener("click", () => act(async () => {
  const result = await confirmed("backfill", {});
  if (!result) return "Cancelled.";
  if (result.plan) return result.plan.summary;
  return [
    ...result.results.map((r) => `${r.sites.join(" + ")} → ${r.subscriptionId}: ${r.ok ? "linked" : r.error}`),
    ...(result.skipped || []).map((k) => `${k.site}: skipped, ${k.reason}`),
  ].join("\n") || "Nothing to do.";
}));

load().catch((error) => say(error.message, true));
