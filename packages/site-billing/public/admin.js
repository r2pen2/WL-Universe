// billing.joed.dev/admin (served by packages/site-billing/lib/admin.js). No build step: plain DOM.
"use strict";

const $ = (id) => document.getElementById(id);
let sites = [];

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

function say(text, isError = false) {
  $("message").textContent = text || "";
  $("message").className = isError ? "error" : "";
}

async function api(path, body) {
  const res = await fetch(`/admin/api/${path}`, body === undefined
    ? { credentials: "same-origin" }
    : { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  let data;
  try {
    data = await res.json();
  } catch {
    throw new Error(`HTTP ${res.status}`);
  }
  if (!res.ok || data.ok === false) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

/** Ask the server for the plan, confirm it, then run it for real. */
async function confirmed(path, body) {
  const first = await api(path, body);
  if (!first.needsConfirm) return first;
  const warnings = (first.plan.warnings || []).map((w) => `\n\n⚠ ${w}`).join("");
  if (!window.confirm(`${first.plan.summary}${warnings}\n\nGo ahead?`)) return null;
  return api(path, { ...body, confirm: true });
}

async function act(button, fn) {
  const buttons = document.querySelectorAll("button");
  buttons.forEach((b) => (b.disabled = true));
  try {
    const message = await fn();
    if (message) say(message);
    await load();
  } catch (error) {
    say(error.message, true);
  } finally {
    buttons.forEach((b) => (b.disabled = false));
  }
}

const date = (unix) => (unix ? new Date(unix * 1000).toISOString().slice(0, 10) : "");

function subscriptionCell(s) {
  if (s.billedWith) return el("span", { class: "muted" }, `with ${s.billedWith}`);
  const sub = s.subscription;
  if (!sub) return el("span", { class: "muted" }, s.customer ? "none" : "");
  const good = ["active", "trialing"].includes(sub.status);
  const bad = ["past_due", "unpaid", "canceled", "incomplete_expired", "paused"].includes(sub.status);
  return el("div", {},
    el("span", { class: `pill ${good ? "ok" : bad ? "bad" : "warn"}` }, sub.status),
    sub.cancelAtPeriodEnd ? el("div", { class: "muted" }, `ends ${date(sub.currentPeriodEnd)}`) : null,
    sub.status === "trialing" && sub.trialEnd ? el("div", { class: "muted" }, `billing from ${date(sub.trialEnd)}`) : null,
    el("div", { class: "muted" }, sub.id));
}

function row(s) {
  const own = !s.billedWith;
  const entitlementClass = s.entitlement === "active" ? "ok" : s.entitlement === "grace" ? "warn" : "bad";
  return el("tr", {},
    el("td", {}, el("strong", {}, s.label), el("div", { class: "muted" }, s.id)),
    el("td", { class: "hosts" }, s.hosts.filter((h) => !h.startsWith("www.")).join(", ")),
    el("td", {},
      s.customer ? (s.customer.email || el("span", { class: "muted" }, "(no email)")) : el("span", { class: "muted" }, own ? "not set" : ""),
      s.customer ? el("div", { class: "muted" }, `${s.customer.id} · ${s.billedWith ? `via ${s.billedWith}` : s.billingSource}`) : null,
      s.startsAt && own ? el("div", { class: "muted" }, `no charge before ${s.startsAt.slice(0, 10)}`) : null,
      s.conflicts.length ? el("div", { class: "bad" }, `also tagged on ${s.conflicts.map((c) => c.email || c.id).join(", ")}`) : null),
    el("td", {}, subscriptionCell(s)),
    el("td", {},
      s.entitlement ? el("span", { class: `pill ${entitlementClass}` }, s.entitlement) : "",
      s.softBlocked ? el("div", { class: "bad" }, "soft-blocked") : null,
      s.composeDesired === "stopped" ? el("div", { class: "bad" }, "stopped") : null,
      s.pastDueSince ? el("div", { class: "muted" }, `past due since ${s.pastDueSince.slice(0, 10)}`) : null),
    el("td", {},
      s.exempt ? el("span", { class: "pill muted" }, "exempt") : s.billingRequired ? el("span", { class: "pill warn" }, "enforced") : el("span", { class: "muted" }, "not enforced"),
      s.billedWith ? el("div", { class: "muted" }, `billed with ${s.billedWith}`) : null),
    el("td", {}, el("div", { class: "actions" },
      own ? el("button", { type: "button", onclick: () => assign(s) }, "Assign email") : null,
      own ? el("button", { type: "button", disabled: !s.customer, onclick: (e) => sendInvoice(e.target, s) }, "Send invoice") : null,
      own && s.joinUrl ? el("button", { type: "button", onclick: () => copyJoin(s) }, "Copy join link") : null,
      el("button", { type: "button", disabled: !s.customer, onclick: (e) => portal(e.target, s) }, "Open portal"))));
}

async function load() {
  const data = await api("sites");
  sites = data.sites;
  $("who").textContent = data.admin ? `Signed in as ${data.admin}` : "";
  $("refreshed").textContent = [
    data.directoryRefreshedAt ? `Stripe read ${new Date(data.directoryRefreshedAt).toLocaleString()}` : "Stripe not read yet",
    data.stripeConfigured ? null : "STRIPE_SECRET_KEY not set",
    data.priceConfigured ? null : "shared price not configured",
  ].filter(Boolean).join(" · ");
  $("sites").replaceChildren(...sites.map(row));
}

function assign(site) {
  $("assign-title").textContent = `Billing email for ${site.label}`;
  $("assign-email").value = site.customer?.email || "";
  $("assign-starts").value = "";
  const dialog = $("assign");
  dialog.onclose = () => {
    if (dialog.returnValue !== "ok") return;
    const email = $("assign-email").value.trim();
    const startsAt = $("assign-starts").value.trim();
    act(null, async () => {
      const result = await confirmed("assign-email", { site: site.id, email, ...(startsAt ? { startsAt } : {}) });
      if (!result) return "Cancelled.";
      if (result.plan?.unchanged) return result.plan.summary;
      return [`${site.label} now bills to ${result.customer.email}${result.created ? " (new Stripe customer)" : ""}.`, ...(result.warnings || [])].join("\n");
    });
  };
  dialog.showModal();
}

function sendInvoice(button, site) {
  act(button, async () => {
    const result = await confirmed("send-invoice", { site: site.id });
    if (!result) return "Cancelled.";
    if (result.trialEnd) return `Subscription ${result.subscription.id} started for ${site.label}; Stripe sends the first invoice on ${date(result.trialEnd)}.`;
    return `Subscription ${result.subscription.id} started for ${site.label}. ${result.emailed ? "Stripe emailed the invoice." : "Invoice not emailed yet (Stripe sends it when it finalizes)."}${result.invoice?.url ? `\n${result.invoice.url}` : ""}`;
  });
}

async function copyJoin(site) {
  try {
    await navigator.clipboard.writeText(site.joinUrl);
    say(`Copied ${site.label}'s join link: ${site.joinUrl}`);
  } catch {
    window.prompt("Copy the join link:", site.joinUrl);
  }
}

function portal(button, site) {
  if (!window.confirm(`Open the Stripe billing portal as ${site.customer?.email || site.label}'s customer? It creates a short-lived portal session in Stripe.`)) return;
  // Open the tab now, while the click still counts as a user gesture, and point it at Stripe once the
  // session exists.
  const tab = window.open("about:blank", "_blank");
  if (tab) tab.opener = null;
  act(button, async () => {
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

$("reconcile").addEventListener("click", (e) => act(e.target, async () => {
  const result = await api("reconcile", {});
  const errors = result.results.filter((r) => r.error);
  return `Reconciled ${result.results.length} sites with Stripe.${errors.length ? ` Errors: ${errors.map((r) => `${r.id}: ${r.error}`).join("; ")}` : ""}`;
}));

$("backfill").addEventListener("click", (e) => act(e.target, async () => {
  const result = await confirmed("backfill", {});
  if (!result) return "Cancelled.";
  if (result.plan) return result.plan.summary;
  return result.results.map((r) => `${r.site}: ${r.ok ? "tagged" : r.error}`).join("\n") || "Nothing to do.";
}));

load().catch((error) => say(error.message, true));
