type ServiceRuntimeConfig = {
  url?: string;
  apiKey?: string;
  site?: string;
};

type ServiceOptions = {
  site?: string;
  apiUrl?: string;
  apiKey?: string;
};

type ClientBehavior = {
  /** False for services with public endpoints (wl-events): requests go out without an API key. */
  requireApiKey?: boolean;
};

function readEnv(name: string): string {
  const value = (process.env as Record<string, string | undefined>)[name];
  return typeof value === "string" ? value : "";
}

function readWindow(key: string): ServiceRuntimeConfig {
  if (typeof window === "undefined") return {};
  const cfg = (window as unknown as Record<string, ServiceRuntimeConfig | undefined>)[key];
  return cfg && typeof cfg === "object" ? cfg : {};
}

/**
 * Shared client for wl-auth / wl-forms style microservices.
 */
export class WlServiceClient {
  site: string;
  apiUrl: string;
  apiKey: string;
  private configLoaded = false;
  private readonly windowKey: string;
  private readonly configPath: string;
  private readonly defaultUrl: string;
  private readonly envPrefix: string;
  private readonly requireApiKey: boolean;

  constructor(
    envPrefix: string,
    windowKey: string,
    configPath: string,
    defaultUrl: string,
    options: ServiceOptions = {},
    behavior: ClientBehavior = {},
  ) {
    this.envPrefix = envPrefix;
    this.requireApiKey = behavior.requireApiKey !== false;
    this.windowKey = windowKey;
    this.configPath = configPath;
    this.defaultUrl = defaultUrl;
    const win = readWindow(windowKey);
    this.site =
      options.site ||
      win.site ||
      readEnv(`REACT_APP_${envPrefix}_SITE`) ||
      readEnv(`${envPrefix}_SITE`) ||
      "";
    this.apiUrl = (
      options.apiUrl ||
      win.url ||
      readEnv(`REACT_APP_${envPrefix}_URL`) ||
      readEnv(`${envPrefix}_URL`) ||
      defaultUrl
    ).replace(/\/$/, "");
    this.apiKey =
      options.apiKey ||
      win.apiKey ||
      readEnv(`REACT_APP_${envPrefix}_API_KEY`) ||
      readEnv(`${envPrefix}_API_KEY`) ||
      "";
  }

  configure(options: ServiceOptions) {
    if (options.site) this.site = options.site;
    if (options.apiUrl) this.apiUrl = options.apiUrl.replace(/\/$/, "");
    if (options.apiKey) this.apiKey = options.apiKey;
    this.configLoaded = false;
    return this;
  }

  private async ensureConfig() {
    if (this.configLoaded) return;
    this.configLoaded = true;
    if ((this.apiKey || !this.requireApiKey) && this.site) return;
    try {
      const response = await fetch(this.configPath, {
        headers: { Accept: "application/json" },
      });
      if (!response.ok) return;
      const cfg = (await response.json()) as ServiceRuntimeConfig;
      if (cfg.url && (!this.apiUrl || this.apiUrl === this.defaultUrl)) {
        this.apiUrl = String(cfg.url).replace(/\/$/, "");
      }
      if (!this.apiKey && cfg.apiKey) this.apiKey = cfg.apiKey;
      if (!this.site && cfg.site) this.site = cfg.site;
    } catch (error) {
      console.warn(`WlServiceClient: failed to load ${this.configPath}`, error);
    }
  }

  urlFor(apiPath: string): string {
    const path = apiPath.startsWith("/") ? apiPath : `/${apiPath}`;
    return `${this.apiUrl}${path}`;
  }

  async fetch(apiPath: string, init: RequestInit = {}): Promise<Response> {
    await this.ensureConfig();
    if (!this.site) {
      throw new Error(`WlServiceClient(${this.envPrefix}): site is not configured`);
    }
    if (!this.apiKey && this.requireApiKey) {
      throw new Error(`WlServiceClient(${this.envPrefix}): API key is not configured`);
    }
    const headers = new Headers(init.headers || {});
    if (this.apiKey && !headers.has("Authorization")) {
      headers.set("Authorization", `Bearer ${this.apiKey}`);
    }
    if (!headers.has("X-WL-Site")) {
      headers.set("X-WL-Site", this.site);
    }
    const url = new URL(this.urlFor(apiPath));
    if (!url.searchParams.has("site")) {
      url.searchParams.set("site", this.site);
    }
    return fetch(url.toString(), { ...init, headers });
  }
}

let authShared: WlServiceClient | null = null;
let formsShared: WlServiceClient | null = null;

export function getAuthClient(): WlServiceClient {
  if (!authShared) {
    authShared = new WlServiceClient(
      "WL_AUTH",
      "__WL_AUTH__",
      "/wl-auth-config",
      "https://wl-auth.joed.dev",
    );
  }
  return authShared;
}

export function configureAuthClient(options: ServiceOptions) {
  return getAuthClient().configure(options);
}

export function getFormsClient(): WlServiceClient {
  if (!formsShared) {
    formsShared = new WlServiceClient(
      "WL_FORMS",
      "__WL_FORMS__",
      "/wl-forms-config",
      "https://wl-forms.joed.dev",
    );
  }
  return formsShared;
}

export function configureFormsClient(options: ServiceOptions) {
  return getFormsClient().configure(options);
}

let eventsShared: WlServiceClient | null = null;

/**
 * wl-events (WL-28): event ticket availability and Stripe Checkout. Its site endpoints are public,
 * so it needs no API key; the site comes from `configureEventsClient({ site })` or `window.__WL_EVENTS__`.
 */
export function getEventsClient(): WlServiceClient {
  if (!eventsShared) {
    eventsShared = new WlServiceClient(
      "WL_EVENTS",
      "__WL_EVENTS__",
      "/wl-events-config",
      "https://wl-events.joed.dev",
      {},
      { requireApiKey: false },
    );
  }
  return eventsShared;
}

export function configureEventsClient(options: ServiceOptions) {
  return getEventsClient().configure(options);
}

export type EventAvailability = {
  ok: boolean;
  onSale: boolean;
  /** Why it isn't on sale: "status", "no-price", "no-start", "started", "sold-out" or "not-connected". */
  reason: string | null;
  ticketPrice: number | null;
  capacity: number | null;
  taken: number;
  /** Spots left, or null when the event has no capacity. */
  left: number | null;
  /** Most spots one purchase can take: min(4, left). */
  maxQuantity: number;
};

/** GET /v1/events/:site/:eventId/availability on wl-events. */
export async function fetchEventAvailability(eventId: string): Promise<EventAvailability> {
  const client = getEventsClient();
  const res = await client.fetch(`/v1/events/${encodeURIComponent(client.site)}/${encodeURIComponent(eventId)}/availability`);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`);
  return body as EventAvailability;
}

/**
 * POST /v1/checkout on wl-events: holds the spots and returns the Stripe Checkout URL to send the
 * visitor to. Rejects with the service's message (sold out, not on sale, ...) on failure.
 */
export async function startEventCheckout(input: { eventId: string; quantity: number; name: string; email: string }): Promise<string> {
  const client = getEventsClient();
  const res = await client.fetch("/v1/checkout", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...input,
      site: client.site,
      returnOrigin: typeof window !== "undefined" ? window.location.origin : undefined,
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body?.url) throw new Error(body?.error || `HTTP ${res.status}`);
  return body.url as string;
}

// ---------------------------------------------------------------------------------------------
// Bookings (WL-39) on wl-events: open times and booking are public; the admin list and cancel
// send the signed-in admin's Firebase ID token, which wl-events checks through wl-auth.

/** An error from wl-events with its HTTP status and reason (e.g. 409 "taken"). */
export class BookingError extends Error {
  status: number;
  reason: string | null;
  constructor(message: string, status: number, reason: string | null = null) {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

async function eventsJson(path: string, init?: RequestInit): Promise<any> {
  const res = await getEventsClient().fetch(path, init);
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body?.ok === false) throw new BookingError(body?.error || `HTTP ${res.status}`, res.status, body?.reason || null);
  return body;
}

export type BookingSlots = {
  /** Open start times, "YYYY-MM-DDTHH:MM" in America/New_York. */
  slots: string[];
  /** The booking's length: the offering's default, or the visitor's pick for space rental. */
  minutes: number;
  /** The total in US dollars for that length (0 when free). */
  price: number;
};

/** GET /v1/bookings/:site/slots on wl-events. */
export async function fetchBookingSlots(offeringId: string, date: string, minutes?: number): Promise<BookingSlots> {
  const client = getEventsClient();
  const q = new URLSearchParams({ offering: offeringId, date });
  if (minutes) q.set("minutes", String(minutes));
  return eventsJson(`/v1/bookings/${encodeURIComponent(client.site)}/slots?${q}`);
}

/**
 * POST /v1/bookings on wl-events. Resolves to { confirmed: true } for a free offering, or { url } to
 * send the visitor to Stripe Checkout. Rejects with a BookingError (409 when the time was taken).
 */
export async function createBooking(input: {
  offeringId: string;
  start: string;
  minutes?: number;
  name: string;
  email: string;
  message?: string;
}): Promise<{ confirmed?: boolean; url?: string; bookingId: string }> {
  const client = getEventsClient();
  return eventsJson("/v1/bookings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...input,
      site: client.site,
      returnOrigin: typeof window !== "undefined" ? window.location.origin : undefined,
    }),
  });
}

export type BookingSummary = {
  id: string;
  offeringName: string;
  start: string;
  end: string;
  status: "held" | "confirmed";
  name: string;
  email: string;
  message: string;
  /** The price in cents when booked (0 when free). */
  amount: number;
  /** What Stripe charged, in cents, once paid. */
  amountTotal: number | null;
  paid: boolean;
};

/** GET /v1/bookings/:site (admins): upcoming bookings, soonest first. */
export async function fetchBookings(idToken: string): Promise<BookingSummary[]> {
  const client = getEventsClient();
  const body = await eventsJson(`/v1/bookings/${encodeURIComponent(client.site)}`, {
    headers: { "X-Firebase-Auth": `Bearer ${idToken}` },
  });
  return body.bookings || [];
}

/** POST /v1/bookings/:site/:id/cancel (admins): frees the booking's time. Refunds stay in Stripe. */
export async function cancelBooking(bookingId: string, idToken: string): Promise<void> {
  const client = getEventsClient();
  await eventsJson(`/v1/bookings/${encodeURIComponent(client.site)}/${encodeURIComponent(bookingId)}/cancel`, {
    method: "POST",
    headers: { "X-Firebase-Auth": `Bearer ${idToken}` },
  });
}

// ---------------------------------------------------------------------------------------------
// Event roster and check-in (WL-29), refunds and cancellations (WL-30) on wl-events: admins only,
// with the signed-in admin's Firebase ID token like the bookings list.

export type RosterRegistration = {
  id: string;
  name: string;
  email: string;
  /** Spots this registration holds. */
  quantity: number;
  status: "paid" | "held" | "cancelled" | "refunded";
  createdAt: string | null;
  paidAt: string | null;
  /** What Stripe charged, in cents. */
  amountTotal: number | null;
  currency: string | null;
  /** Refunded so far, in cents (a partial refund made in Stripe keeps the spots). */
  amountRefunded: number | null;
  refundedAt: string | null;
  /** "admin" (from the roster) or "stripe" (refunded in Stripe's dashboard). */
  refundSource: string | null;
  cancelledAt: string | null;
  checkedIn: boolean;
  checkedInAt: string | null;
};

export type EventRoster = {
  event: { id: string; title: string; startsAt: string; status: string; capacity: number | null };
  registrations: RosterRegistration[];
  /** In spots. `left` is null when the event has no capacity. */
  counts: { capacity: number | null; paid: number; held: number; left: number | null; checkedIn: number; refunded: number; cancelled: number };
  /** The storefront's cancellation and refund policy (WL-40), "" when none. */
  policy: string;
};

const eventAdminPath = (eventId: string, rest: string) =>
  `/v1/events/${encodeURIComponent(getEventsClient().site)}/${encodeURIComponent(eventId)}${rest}`;

/** GET /v1/events/:site/:eventId/roster (admins). */
export async function fetchEventRoster(eventId: string, idToken: string): Promise<EventRoster> {
  return eventsJson(eventAdminPath(eventId, "/roster"), { headers: { "X-Firebase-Auth": `Bearer ${idToken}` } });
}

/** POST .../registrations/:id/check-in (admins): checks a paid registration in or out. */
export async function setRegistrationCheckedIn(eventId: string, registrationId: string, checkedIn: boolean, idToken: string): Promise<RosterRegistration> {
  const body = await eventsJson(eventAdminPath(eventId, `/registrations/${encodeURIComponent(registrationId)}/check-in`), {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Firebase-Auth": `Bearer ${idToken}` },
    body: JSON.stringify({ checkedIn }),
  });
  return body.registration;
}

/** POST .../registrations/:id/cancel (admins): frees the spots, and with `refund` refunds the payment in full. */
export async function cancelRegistration(eventId: string, registrationId: string, refund: boolean, idToken: string): Promise<RosterRegistration> {
  const body = await eventsJson(eventAdminPath(eventId, `/registrations/${encodeURIComponent(registrationId)}/cancel`), {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Firebase-Auth": `Bearer ${idToken}` },
    body: JSON.stringify({ refund }),
  });
  return body.registration;
}

/** POST /v1/events/:site/:eventId/refund-all (admins): refunds everyone on a cancelled event. */
export async function refundEveryone(eventId: string, idToken: string): Promise<{ refunded: number; failed: { id: string; name: string; error: string }[] }> {
  return eventsJson(eventAdminPath(eventId, "/refund-all"), { method: "POST", headers: { "X-Firebase-Auth": `Bearer ${idToken}` } });
}
