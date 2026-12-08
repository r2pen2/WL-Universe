// billing.joed.dev/admin/notices (lib/notices-admin.js). Text from the server is only ever set with
// textContent.
(function () {
  const $ = (id) => document.getElementById(id);
  let readOnly = false;

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === "onclick") node.addEventListener("click", v);
      else if (v !== false && v != null) node.setAttribute(k, v === true ? "" : v);
    }
    for (const c of children) if (c != null) node.append(c instanceof Node ? c : String(c));
    return node;
  }

  const when = (iso) => (iso ? new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "");

  function say(text, error) {
    $("message").textContent = text || "";
    $("message").className = error ? "error" : "";
  }

  async function api(path, body) {
    const res = await fetch(`/admin/notices/api/${path}`, body
      ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), credentials: "same-origin" }
      : { credentials: "same-origin" });
    const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    if (!res.ok || data.ok === false) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  async function decide(n, action) {
    const names = n.sites.map((s) => s.label).join(", ");
    const question = action === "approve"
      ? `Send "${n.subject}" to ${n.to} now?`
      : `Skip the "${n.label}" email for ${names}? It won't be sent.${n.kind === "grace" || n.kind === "reminder" ? " Without a warning the site isn't paused for this late payment." : ""}`;
    if (!window.confirm(question)) return;
    say(action === "approve" ? "Sending…" : "Skipping…");
    try {
      const r = await api("decide", { kind: n.kind, site: n.site, action });
      say(action === "approve" ? `Sent to ${r.to}.` : "Skipped.");
    } catch (error) {
      say(error.message, true);
    }
    load();
  }

  function renderPending(list) {
    const box = $("pending");
    box.replaceChildren();
    if (!list.length) {
      box.append(el("p", { class: "muted" }, "Nothing waiting."));
      return;
    }
    for (const n of list) {
      box.append(
        el("div", { class: "card" },
          el("div", { class: "meta" },
            el("b", {}, n.label), " · ", n.sites.map((s) => s.label).join(", "), " · queued ", when(n.createdAt),
            n.pauseAt ? ` · pause date if sent now: ${when(n.pauseAt)}` : ""),
          el("div", { class: "meta" }, "To: ", n.to || "(no billing email on file)", n.cc ? `  ·  Cc: ${n.cc}` : ""),
          el("div", { class: "meta" }, "Subject: ", el("b", {}, n.subject)),
          el("pre", {}, n.text),
          el("div", { class: "actions" },
            el("button", { disabled: readOnly || !n.to, onclick: () => decide(n, "approve") }, "Approve & send"),
            el("button", { disabled: readOnly, onclick: () => decide(n, "skip") }, "Skip"))));
    }
  }

  function renderRecent(list) {
    const box = $("recent");
    box.replaceChildren();
    if (!list.length) {
      box.append(el("p", { class: "muted" }, "Nothing yet."));
      return;
    }
    box.append(el("table", {},
      el("thead", {}, el("tr", {}, ...["When", "Site", "Email", "Status", "Subject / to", "By"].map((h) => el("th", {}, h)))),
      el("tbody", {}, ...list.map((r) => el("tr", {},
        el("td", {}, when(r.at)),
        el("td", {}, r.label),
        el("td", {}, r.kindLabel),
        el("td", { class: r.status }, r.status, r.reason ? ` (${r.reason})` : ""),
        el("td", {}, r.subject || "", r.to ? ` → ${r.to}` : ""),
        el("td", {}, r.by || ""))))));
  }

  async function load() {
    try {
      const data = await api("list");
      readOnly = data.readOnly;
      $("banner").replaceChildren(
        ...(data.readOnly ? [el("div", { class: "banner" }, "Read-only deployment: nothing can be sent or skipped here.")] : []),
        ...(!data.enabled ? [el("div", { class: "banner" }, "Late-payment emails are switched off (BILLING_NOTICES_ENABLED=false).")] : []));
      renderPending(data.pending);
      renderRecent(data.recent);
    } catch (error) {
      say(error.message, true);
    }
  }

  load();
})();
