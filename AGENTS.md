# AGENTS.md

House rules for agents working in WL-Universe. They apply to every WL site (`packages/<site>/client`) and to any new site or site port. When one of these rules conflicts with how an older site does things, follow the rule.

## 1. Contact info is always a WL contact component

Every email address, phone number and street address on a site is rendered with a web-legos contact component. Never write it as plain text, a hard-coded `mailto:`/`tel:`/`callto:` link, or a WL text id.

| Shows | Component | Link it builds |
| --- | --- | --- |
| Email address | `WLEmailAddress` | `mailto:` |
| Phone number | `WLPhoneNumber` | `tel:+1…` (handles any format, vanity letters, extensions) |
| Street address | `WLStreetAddress` | Google Maps search (`singleLine` joins the lines with commas) |
| All of one type | `WLContactList type="email"` | one link each (`block` for one per line) |

```jsx
import { WLEmailAddress, WLPhoneNumber, WLStreetAddress } from "../libraries/Web-Legos/components/Contacts.jsx";

<WLEmailAddress fallback="info@example.com" />
<WLPhoneNumber fallback="(617) 555-0123" className="site-contact__value" />
<WLStreetAddress fallback={"38 Church St, 2nd Floor\nWinchester, MA 01890"} />
<WLEmailAddress fallback="info@example.com" style={{ color: "#8C8C8C", fontSize: "1.125rem" }} />
```

- **No contact text around them.** Footers and contact sections show only these components. Don't add a WL text block or hand-written copy that repeats the address, phone or email, or labels like "Click here to email us" or "Media inquiries:". The link text is always the value itself.
- **Styling.** Customize only with `style` and `className`. There are no render props or wrappers.
- **Where the values live.** They are stored in the CMS (wl-cms model collection `siteContacts`, one per siteKey). A site can have any number of each type. Pick one with `id` or `index`; with neither, you get the first of its type.
- **Fallbacks.** `fallback` is the value shown until the CMS has one. Put a site's fallbacks in one place (e.g. `CONTACTS` in `content.js`).
- **Seeding.** Add the site's starting contacts to [deploy/cms/site-contacts.json](deploy/cms/site-contacts.json). The deploy workflow seeds a site from that file only while its CMS has none.
- **Editing.** Admins edit contacts in the **Contact info** menu. `FooterAuthButton` adds the Contact info button and makes the components clickable for admins, so the site needs no extra wiring beyond rendering `FooterAuthButton`.
- **Icon buttons and other hrefs.** For a link that isn't the address itself (an envelope icon, a "Call us" button), use `useContactHref("phone", { fallback })` from `api/contacts.ts` instead of a literal href.
- **Contact info inside CMS paragraphs.** Emails and phone numbers that appear in running text are linked automatically when WL text renders. Don't hand-write links into seeded copy.
- **Exceptions.** Only `window.alert` strings, form placeholders and `MailManager` recipient lists may contain a bare address.

## 2. Forms go through wl-forms, with a site-mail notification

Every form a visitor submits (contact, inquiry, sign-up) saves a `FormResponse` through wl-forms and sends an email through site-mail. Never use `mailto:` forms, third-party form services, Wix/Google Forms embeds, or Firestore writes from the client.

- **Saving the response.** `new FormResponse(formId)` from `api/admin.ts`, with readable `content` keys (e.g. "First Name"). `formId` is `<site>-<form>`, e.g. `room01890-inquiry`. Responses land in the shared `siteForms` collection.
- **Notification.** Create a `MailManager` in `App.jsx` for the site's profile and send a short summary of the submission. Where it goes is set by the client in the **Contact info** menu ("Contact form messages go to", stored as `formRecipient` entries in `siteContacts`). Seed the client's address there in [deploy/cms/site-contacts.json](deploy/cms/site-contacts.json) and also pass it to `addRecipientEmail()` as the fallback. Add `joedobbelaar@gmail.com` with `addHiddenRecipient()` so it is always copied but never listed in the menu.
- **Success and errors.** Show success if either the form save or the email went through. Show a friendly error only if both failed, and include `WLEmailAddress` in it.
- **Spam.** Add a hidden honeypot field. Only add reCAPTCHA if the site already has a key for its domain.
- **Registration.** Register the site in [packages/wl-forms/lib/sites.js](packages/wl-forms/lib/sites.js) and set up the mail profile (`SITE_<SLUG>_*` in site-mail).

## 3. Porting a site into WL-Universe

When asked to rebuild an existing site, the first pass should include all of this:

- **New package.** Hand-written React site in `packages/<slug>/` (built with the shared Vite config, `scripts/vite/wl-site.config.mjs`; its `vite.config.mjs` is the same three lines as every site's), copied from the newest v2 site (currently `room01890`, or `boston-mixtape`), with a new siteKey in the shared `wladminportal` project. Work on a branch or worktree off `main`.
- **Text.** Every piece of copy is a WL header or text element (`WLLayoutHeader` / `WLLayoutText`, or `WLHeaderV2` / `WLTextV2`) with a readable kebab-case id per section (`hero-header`, `footer-mission-text`). Keep the source copy exactly, typos included, in `content.js`; it doubles as the fallback. Seed it with a `scripts/seed-cms.mjs`.
- **Images.** Every photo is a `WLImageV2`, loaded from the source site's own image files and seeded into the CMS. Logos and SVG icons/glyphs are downloaded into `source-assets/` and bundled.
- **Contact info and forms.** Contact info follows rule 1 and forms follow rule 2.
- **Reuse web-legos.** Use `WLNav` with `WLNav.Toggle` for the header and mobile menu, `WLFooterSocials` and `FooterAuthButton` in the footer. Add anything generic to web-legos (additively; every SPA site rebuilds when it changes) rather than to the site.
- **Layout.** Match the source at desktop, tablet and phone widths: compare screenshots side by side, and check the text against the source.
- **Registration.** Register the site everywhere a new site goes: `wl-cms`, `wl-auth` and `wl-forms` `lib/sites.js`; `scripts/dev/catalog.mjs`; `scripts/qa/apps.mjs` (with `provision`); `deploy/compose/<slug>.yml` and its env examples; liveness; site audit; fleet inventory; Umami.
- **Deploy.** Deploy at `<slug>.joed.dev` through the normal pipeline. After merging, note the manual steps (Firebase authorized domain, Umami provisioning).

## 4. The lint enforces these rules

`npm run lint:wl` checks every site's `client/src` with the rules in [tools/wl-lint](tools/wl-lint). It runs on every PR as **WL lint**, and new violations fail it.

| Rule | Catches | Use instead |
| --- | --- | --- |
| `wl/contact-links` | `mailto:` / `tel:` / `callto:` strings | `WLEmailAddress` / `WLPhoneNumber`, `useContactHref()` |
| `wl/no-contact-text` | Emails and phone numbers written into JSX | WL contact components |
| `wl/wl-text` | `<h1>`–`<h6>` / `<p>` with hard-coded copy | `WLHeaderV2` / `WLLayoutHeader`, `WLTextV2` / `WLLayoutText` |
| `wl/wl-images` | `<img>` whose `src` isn't an imported asset or `cmsAssetUrl()` | `WLImageV2` |
| `wl/wl-forms` | `firebase/firestore`, EmailJS, `<form action>` | `FormResponse` (wl-forms) and `MailManager` (site-mail) |

- **Where the rules don't apply.** web-legos (and its synced copy in `libraries/`) is where raw primitives may live. Sites import the WL component instead.
- **The baseline.** Violations that existed when the lint was added are listed in `tools/wl-lint/eslint-suppressions.json`.
  - Fixing one requires pruning it from that file in the same PR: `npm run lint:wl -- --prune-suppressions`. CI checks this, so the baseline only shrinks.
  - **Never** run `--suppress-all` to get a new violation through; fix it.
- **Installing.** `npm ci --prefix tools/wl-lint`. It is kept out of the workspaces on purpose, so its ESLint 10 stays out of the root lockfile.

## 5. Integration tests

- **Where.** `tests/integration/` (helpers in `tests/integration/lib/`). One suite per app, `<app>.integration.test.mjs`.
- **How they run.** After a PR's QA preview deploys, the `integration` job in `qa-preview.yml` calls `r2pen2/sdet/.github/workflows/integration.yml@v1`, which runs `npm run integration` with `SDET_TARGET`, `SDET_PR`, `SDET_URLS`, `SDET_RUN_ID` and `SDET_RESULTS` (JUnit) and reports on the PR. A failure fails the PR.
- **What they test.** Service-level interactions only: services calling each other over HTTP against the deployed URLs, checked against each service's documented behaviour.
  - No simulated user flows and no browser.
  - No test accounts on third parties (no Stripe connected accounts, no test payments).
  - No host secrets or files: use what the deployed services expose publicly (e.g. a site's `/wl-config.js`).
  - Anything a test creates carries the run id and is deleted in `after()`, pass or fail.

## 6. Cloudflare (DNS, tunnel, email forwarding)

- **The token lives only in GitHub.** `CLOUDFLARE_API_TOKEN` is a repository secret; it can't be read locally or
  through the API. Cloudflare changes run in GitHub Actions, never from a local shell.
- **A client's own domain:** run the `cloudflare site domain` workflow
  (`gh workflow run cloudflare-site-domain.yml -f domain=<domain> [-f forward_secret=<SECRET_NAME>]`). It creates
  the zone (and prints the nameservers to set at the registrar), points `<domain>` and `www` at the glados tunnel,
  adds the tunnel ingress to Traefik, and optionally sets up Email Routing. It's idempotent: re-run it after the
  nameservers switch. Script: `scripts/cloudflare/setup-site-domain.mjs`.
- **Private values** (a client's forwarding address) go in their own repository secret, passed by name with
  `forward_secret`, never as a workflow input. Logs on this public repo are public.
- If a step fails for a missing permission, the error names the permission; Joe edits the token in Cloudflare.
- Also: the site's Traefik `Host()` rule in `deploy/compose/<app>.yml`, and its Firebase Auth authorized domain.

## 7. Auth is SSO, access is Lumos

- **Adding auth to a page or app = the joed.dev SSO.** Put Traefik's `sso@file` middleware on its router (a
  separate router with a `PathPrefix` if only part of the host is private). Don't build a login, an API-key
  page, or a Firebase sign-in for an admin tool. The app reads the signed-in email from `X-Auth-Request-Email`.
  Any public router on the same host strips that header.
- **Who may get in = Lumos.** Access grants live in r2pen2/it `lumos/lumos.json` (or the admin tab on
  access.joed.dev). sso@file asks access.joed.dev on every request, so the app trusts the header and keeps
  **no email allowlist of its own**: no `*_ADMIN_EMAILS` env var, GitHub variable or hard-coded list. A new host
  shows up in Lumos under "New" the first time it's opened. Add it properly (name, group, `gated: true`) in
  r2pen2/it.
- **Credentials = Lumos too.** OIDC clients for an app (`oidc.redirect_uris`) are registered on its Lumos entry,
  not invented per app.
- Refuse with 404, never 401/403, behind sso@file: the SSO chain turns those into a sign-in redirect loop.
- Example: billing.joed.dev/admin (`deploy/compose/site-billing.yml`, `packages/site-billing/lib/admin-auth.js`).

## 8. General

- **Where things go.** Only WL services and sites belong in this repo. Other infrastructure lives in its own repo. Admin access goes through joed.dev SSO and Lumos (section 7).
- **Privacy.** Don't put clients' private details in this public repo (billing details come from secrets). Contact info that is already published on a client's site is fine.
- **Commits.** Commit as the repo's existing author identity, and open a PR. The QA preview (`pr-<n>-<app>.joed.dev`) must come up before merging.
