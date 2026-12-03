# @wl-universe/wl-auth

Shared `/site-auth` microservice (permissions). Port **3022**.

```powershell
npm run stack
# or
npm start -w @wl-universe/wl-auth
```

Auth: `Authorization: Bearer <WL_AUTH_API_KEY>` + `X-WL-Site`.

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
