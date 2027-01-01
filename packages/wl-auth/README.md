# @wl-universe/wl-auth

Shared `/site-auth` microservice (permissions). Port **3022**.

```powershell
npm run stack
# or
npm start -w @wl-universe/wl-auth
```

Auth: `Authorization: Bearer <WL_AUTH_API_KEY>` + `X-WL-Site`.

## Who is this admin (`GET /whoami`)

For other WL services (wl-events' bookings admin, WL-39). Send the site admin's Firebase ID token as
`X-Firebase-Auth: Bearer <token>` (plus the usual API key and `X-WL-Site`). wl-auth verifies it with Firebase
Admin on the site's project and answers `{ ok, uid, email, permissions }`, the same check `/change-requests`
makes (SSO admins of the site are `op`). 401 without a token or with a bad one.

## Logs, and debugging a failed admin sign-in

Logs go to stdout (logs.joed.dev) and, with `OTEL_EXPORTER_OTLP_ENDPOINT` set, through the OpenTelemetry
Collector to Loki (14 days). In Grafana → Explore → Loki: `{service_name="wl-auth"} |= "sign_in"`.

Google sign-in happens in the browser, so `FooterAuthButton` reports each step to `POST /sign-in-events`:
`sign_in_started`, then `sign_in_failed` (Firebase `code`) or `sign_in_signed_in` (`email`, `admin`), with a
shared `attempt` id. A start with nothing after it means Google's window never reported back. The browser sends
these, so treat them as hints, not proof.

## Content change requests

`POST /change-requests` (a site admin, signed in) files a Plane ticket labelled with the site's slug.

- **Email thread.** The client gets a confirmation ("[Change request] WL-24 · example.com"), with
  `CHANGE_REQUEST_NOTIFY_TO` CC'd and replies going there too. Answer the client with Reply All. If the
  client can't be emailed, only the internal notification goes out. The thread is saved in the site's
  Firestore, in `changeRequests/<ticket>`, where only wl-auth can read it.
- **"It's done."** Every 2 minutes `lib/resolutions.js` looks for change-request tickets that moved to
  Done in the last 14 days. Ten minutes after a ticket closes, the client gets a reply in the thread, then
  Plane gets an "Emailed …" comment. The email carries the ticket's **latest comment**, leaving out the
  automatic "Done: merged …" ones. Write that comment for the client, before or within ten minutes of
  closing. Cancelled tickets, and tickets filed before this existed, are never emailed.
- **Sender.** Client mail is sent from site-mail's `support` profile (support@joed.dev), and from
  `billing` until `support` is set up.

Env: see `deploy/compose/wl-auth.env.example`.
