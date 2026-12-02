const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  notifyChangeRequest, buildChangeRequestEmail, buildConfirmationEmail, buildResolvedEmail, threadIdFor, siteLabel,
} = require("./notify");

const details = {
  ticket: { identifier: "WL-5", url: "https://plane.joed.dev/main/browse/WL-5/" },
  site: "you-can-do-it-gardening",
  description: "New <hours>\nMon-Fri 9-5",
  user: { email: "client@example.com", name: "Pat Smith" },
  pageUrl: "https://www.youcandoitgardening.com/contact",
};

/** A site-mail stand-in: records each body; `respond(body)` returns { ok, status, text }. */
function siteMail(respond = () => ({ ok: true })) {
  const sent = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    sent.push({ url, init, body });
    const r = respond(body);
    return { ok: r.ok, status: r.status || 200, text: async () => r.text || "" };
  };
  return { sent, fetchImpl };
}

test("internal email: filterable subject, reply goes to the requester, content escaped", () => {
  const m = buildChangeRequestEmail(details);
  assert.equal(m.subject, "[Change request] WL-5 · you-can-do-it-gardening");
  assert.equal(m.replyTo, "client@example.com");
  assert.match(m.text, /Pat Smith <client@example.com> requested a content change on you-can-do-it-gardening/);
  assert.match(m.text, /Ticket: WL-5 https:\/\/plane.joed.dev\/main\/browse\/WL-5\//);
  assert.match(m.html, /New &lt;hours&gt;<br \/>Mon-Fri 9-5/);
});

test("confirmation: starts the thread, names the site as the client knows it, quotes the request, no Plane link", () => {
  const m = buildConfirmationEmail(details);
  assert.equal(m.subject, "[Change request] WL-5 · youcandoitgardening.com");
  assert.equal(m.messageId, "<change-request-wl-5@joed.dev>");
  assert.match(m.text, /^Hi Pat,/);
  assert.match(m.text, /It's ticket WL-5/);
  assert.match(m.text, /> New <hours>\n> Mon-Fri 9-5/);
  assert.match(m.html, /New &lt;hours&gt;<br \/>Mon-Fri 9-5/);
  assert.doesNotMatch(m.html + m.text, /plane\.joed\.dev/);
});

test("site label falls back to the slug without a page URL", () => {
  assert.equal(siteLabel("nicole-levin", ""), "nicole-levin");
  assert.equal(siteLabel("nicole-levin", "https://nicolelevin.org/x"), "nicolelevin.org");
});

test("new request: client gets the confirmation with Joe CC'd and replies going to Joe", async () => {
  const { sent, fetchImpl } = siteMail();
  assert.equal(await notifyChangeRequest(details, { env: { SITE_MAIL_API_KEY: "k" }, fetchImpl }), "client");
  assert.equal(sent.length, 1);
  const [{ url, init, body }] = sent;
  assert.equal(url, "https://site-mail.joed.dev/v1/send");
  assert.equal(init.headers.Authorization, "Bearer k");
  assert.equal(body.site, "support");
  assert.equal(body.to, "client@example.com");
  assert.equal(body.cc, "joedobbelaar@gmail.com");
  assert.equal(body.replyTo, "joedobbelaar@gmail.com");
  assert.equal(body.messageId, threadIdFor("WL-5"));
  assert.equal(body.priority, "normal");
});

test("while the support sender isn't set up, client mail goes out from billing", async () => {
  const { sent, fetchImpl } = siteMail((b) =>
    b.site === "support" ? { ok: false, status: 400, text: "{\"error\":\"Unknown or unconfigured site 'support'\"}" } : { ok: true });
  assert.equal(await notifyChangeRequest(details, { env: { SITE_MAIL_API_KEY: "k" }, fetchImpl }), "client");
  assert.deepEqual(sent.map((s) => s.body.site), ["support", "billing"]);
  assert.equal(sent[1].body.to, "client@example.com");
});

test("if the client can't be emailed, Joe gets the internal notification", async () => {
  const failing = siteMail((b) => (b.to === "client@example.com" ? { ok: false, status: 502, text: "smtp" } : { ok: true }));
  assert.equal(await notifyChangeRequest(details, { env: { SITE_MAIL_API_KEY: "k" }, fetchImpl: failing.fetchImpl }), "internal");
  const last = failing.sent.at(-1).body;
  assert.equal(last.to, "joedobbelaar@gmail.com");
  assert.equal(last.site, "billing");
  assert.equal(last.priority, "high");
  assert.equal(last.replyTo, "client@example.com");

  const noEmail = siteMail();
  const anonymous = { ...details, user: { email: "", name: "" } };
  assert.equal(await notifyChangeRequest(anonymous, { env: { SITE_MAIL_API_KEY: "k" }, fetchImpl: noEmail.fetchImpl }), "internal");
  assert.equal(noEmail.sent.length, 1);
});

test("never throws: no key, site-mail error, network error", async () => {
  assert.equal(await notifyChangeRequest(details, { env: {}, fetchImpl: async () => { throw new Error("should not call"); } }), false);
  assert.equal(await notifyChangeRequest(details, { env: { SITE_MAIL_API_KEY: "k" }, fetchImpl: siteMail(() => ({ ok: false, status: 502 })).fetchImpl }), false);
  assert.equal(await notifyChangeRequest(details, { env: { SITE_MAIL_API_KEY: "k" }, fetchImpl: async () => { throw new Error("down"); } }), false);
});

test("resolved email: replies in the thread, with Joe's note or a default line", () => {
  const base = { identifier: "WL-5", subject: "[Change request] WL-5 · youcandoitgardening.com", name: "Pat Smith", label: "youcandoitgardening.com", description: "New hours" };
  const plain = buildResolvedEmail({ ...base, note: null });
  assert.equal(plain.subject, "Re: [Change request] WL-5 · youcandoitgardening.com");
  assert.equal(plain.inReplyTo, "<change-request-wl-5@joed.dev>");
  assert.equal(plain.references, "<change-request-wl-5@joed.dev>");
  assert.match(plain.text, /WL-5 is done\.\nThe change you asked for is live on youcandoitgardening.com\./);
  assert.match(plain.text, /> New hours/);

  const noted = buildResolvedEmail({ ...base, note: { text: "Hours updated on Contact.", html: "<p>Hours updated on <b>Contact</b>.</p>" } });
  assert.match(noted.text, /Hours updated on Contact\./);
  assert.match(noted.html, /<p>Hours updated on <b>Contact<\/b>\.<\/p>/);
  assert.doesNotMatch(noted.text, /is live on/);
});
