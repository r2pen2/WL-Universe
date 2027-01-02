import { CmsManager } from "./cms.ts";

function cms() {
  return CmsManager.getShared();
}
export abstract class SiteModel implements FirestoreSerializable {

  constructor(collection: string | null, modelName: string | null) {
    this.collection = collection;
    this.modelName = modelName;
  }
  fromFirestore(data: Object): SiteModel {
    throw new Error(`fromFirestore() not implemented for model: ${this.modelName}`);
  }
  fillConstantExampleData(): SiteModel {
    throw new Error(`fillConstantExampleData() not implemented for model: ${this.modelName}`);
  }
  examples: { [key: string]: Object; };

  id: string | null;
  collection: string | null;
  modelName: string | null = "Site Model";
  booleans: {[key: string]: boolean | null} = {};
  images: {[key: string]: string | null} = {};
  shortStrings: {[key: string]: string | null} = {};
  longStrings: {[key: string]: string | null} = {};
  numbers: {[key: string]: number | null} = {};

  /**
   * Get model data from server and return
   * @returns a promise resolved with model data from server
   * @param setFetched - setter function for model fetched state
   */
  static async get(setFetched: Function) {
    // @ts-ignore
    if (!(new this()).modelName === "Site Model") {
      return new Error("getSandSet() cannot be called on SiteModel parent class.")
    }
    return new Promise((resolve, reject) => {
      // @ts-ignore
      fetchModelData((new this()).collection).then((data) => {
        if (setFetched) {
          setFetched(true);
        }
        resolve(data);
      })
    })
  }

  /**
   * @async
   * Get model data from the server and call setter function for the state
   * @param setter - setter function for model state
   * @param setFetched - setter function for model fetched state
   */
  static async getAndSet(setter: Function, setFetched: Function) {
    // @ts-ignore
    if (!(new this()).modelName === "Site Model") {
      return new Error("getSandSet() cannot be called on SiteModel parent class.")
    }
    // @ts-ignore
    fetchModelData((new this()).collection).then((data: any[]) => {
      if (setFetched) {
        setFetched(true);
      }
      setter(sortByOrder(data));
    })
  }

  /**
   * Turn this {@link SiteModel} into a Firestore compatible JSON object
   * @returns Firestore compatible object
   */
  toFirestore() {
    return { ...this.booleans, ...this.images, ...this.shortStrings, ...this.longStrings, ...this.numbers, }
  }
}

export abstract class StaticSiteModel extends SiteModel {
  /** State that this SiteModel is static; It cannot be deleted and no more can be created, but it is editable. */
  static: boolean = true;
  /** Text to display in the edit button for this StaticSiteModel */
  editText: string = "";
}

export interface FirestoreSerializable {

  /**
   * fill in example data for this {@link SiteModel} so that we can test offline
   */
  fillConstantExampleData() : SiteModel;

  /** Example data for this {@link SiteModel} to use offline */
  examples: {[key: string]: Object};

  /** Convert this into a Firestore compatible object */
  toFirestore() : Object;

  /** Convert from a Firestore compatible object to a SiteModel */
  fromFirestore(data: any) : SiteModel;
}

export async function sendModelData(collection: string, id: string, data: string) {
  return new Promise((resolve, reject) => {
    console.log("Sending model data to server...");
    cms().fetch(`/site-models`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        collection: collection,
        documentId: id,
        documentData: data,
      }),
    }).then(res => {
      resolve(res.status);
    });
  })
}

export async function fetchModelData(collection: string) {
  return new Promise((resolve, reject) => {
    cms().fetch(`/site-models?collection=${collection}`).then(res => {
      res.json().then(data => {
        resolve(data);
      })
    })
  })
}

export function sortByOrder(array: any[]) {
  return array.sort((a, b) => a.order - b.order);
}

export async function deleteModel(collection: string, id: string) {
  return new Promise((resolve, reject) => {
    cms().fetch(`/site-models`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        collection: collection,
        documentId: id,
        action: "delete",
      }),
    }).then(res => {
      resolve(res.status);
    });
  })
}

export async function createModel(collection: string, data: string) {
  return new Promise((resolve, reject) => {
    cms().fetch(`/site-models`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        collection: collection,
        documentData: data,
        action: "create"
      }),
    }).then(res => {
      resolve(res.status);
    });
  })
}

// ------------------------- Standard Models ---------------------------- /
export class WLTestimonial extends SiteModel {

  /** A SiteModel for basic testimonais— includes an author, message, and order. */
  constructor() { super("testimonials", "Testimonial") }

  booleans = {
  }
  images = {}
  numbers = {
    order: null,
  }
  shortStrings = {
    author: "",
  }
  longStrings = {
    message: "",
  }

  fillConstantExampleData() {
    this.longStrings.message = "Like having a visit from a loving mom and your favorite elementary school teacher who is also a great gardener. :) Jess is so instructive and kind, and practical. After two years of deliberating on a garden design, I was able to cut a new bed shape and start planting immediately. My new garden will cost me next to nothing, whereas the last proposal I was given was for $10K!! So happy I did this.";
    this.shortStrings.author = "Diana Roy";
    return this;
  }

  static examples = {
    default: (new WLTestimonial()).fillConstantExampleData().toFirestore(),
    alternate: (new WLTestimonial()).fillConstantExampleData().toFirestore(),
  }

  fromFirestore(data: any) : WLTestimonial {
    const t = new WLTestimonial();
    t.id = data.id;
    t.shortStrings.author = data.author;
    t.longStrings.message = data.message;
    t.numbers.order = data.order;
    return t;
  }
}

/**
 * A SiteModel for events (a tournament, a class, a meetup): when, where, price and a registration link.
 * Stored in the "events" collection (per siteKey on v2-model sites). Helpers in ./events.js.
 *
 * - `startsAt` / `endsAt`: datetime-local values ("2027-01-15T19:00"), the event's own wall-clock time.
 * - `status`: open | closed | cancelled | draft (draft is hidden from visitors).
 * - `price`: display text ("$20 entry"); `capacity`: number of spots.
 * - `registerUrl`: optional; when set on an open event the site shows a "Register" button.
 * - `kind`: event | lesson | tournament (WL-38; anything else reads as "event"). `level`: beginner |
 *   intermediate | advanced, for lessons only (`eventLevel()` in ./events.js ignores it otherwise).
 */
export class WLEvent extends SiteModel {

  constructor() { super("events", "Event") }

  booleans = {}
  images = {
    image: "",
  }
  numbers = {
    capacity: null,
    /** Online ticket price in US dollars (WL-28). Empty means no online sales; `price` stays display text. */
    ticketPrice: null,
  }
  shortStrings = {
    title: "",
    startsAt: "",
    endsAt: "",
    location: "",
    price: "",
    status: "open",
    registerUrl: "",
    kind: "event",
    level: "",
  }
  longStrings = {
    description: "",
  }

  /** Editor hints for ModelEditModal: friendly labels, input types and the status pull-down. */
  fieldLabels = {
    title: "Title",
    startsAt: "Starts",
    endsAt: "Ends (optional)",
    location: "Location",
    price: "Price (e.g. \"$20 entry\")",
    status: "Status (open, closed, cancelled or draft)",
    registerUrl: "Registration link (optional)",
    description: "Description",
    capacity: "Capacity (spots)",
    kind: "Kind (event, lesson or tournament)",
    level: "Level, for lessons (beginner, intermediate or advanced)",
    ticketPrice: "Ticket price in USD for online sales (leave empty for none)",
    image: "Photo",
  }
  /** Number fields that take decimals (ModelEditModal parses the rest as whole numbers). */
  numberDecimals = {
    ticketPrice: true,
  }
  shortStringTypes = {
    startsAt: "datetime-local",
    endsAt: "datetime-local",
    registerUrl: "url",
  }
  shortStringOptions = {
    status: ["open", "closed", "cancelled", "draft"],
    kind: ["event", "lesson", "tournament"],
    level: ["beginner", "intermediate", "advanced"],
  }

  fillConstantExampleData() {
    this.shortStrings.title = "Mahjong Tournament";
    this.shortStrings.startsAt = "2027-01-15T19:00";
    this.shortStrings.endsAt = "2027-01-15T22:00";
    this.shortStrings.location = "Room 01890, Winchester";
    this.shortStrings.price = "$20 entry";
    this.numbers.capacity = 16;
    this.longStrings.description = "Four rounds of American mahjong. All levels welcome; bring your own card.";
    return this;
  }

  static examples = {
    default: (new WLEvent()).fillConstantExampleData().toFirestore(),
  }

  fromFirestore(data: any) : WLEvent {
    const e = new WLEvent();
    e.id = data.id;
    for (const key of Object.keys(e.shortStrings)) {
      e.shortStrings[key] = data[key] ?? e.shortStrings[key];
    }
    e.longStrings.description = data.description ?? "";
    e.numbers.capacity = data.capacity ?? null;
    e.numbers.ticketPrice = data.ticketPrice ?? null;
    e.images.image = data.image || "";
    return e;
  }
}

/**
 * Storefront-wide settings for a site that sells time in a room (WL-40): opening hours, closed
 * dates, the cancellation and refund policy, and default capacities. One record, stored in the
 * "storefrontSettings" collection (per siteKey on v2-model sites: storefrontSettings-R01). Helpers in
 * ./storefront.js.
 *
 * - `hoursMon` … `hoursSun`: "HH:MM-HH:MM" in America/New_York; empty means closed that day.
 * - `closedDates`: one "YYYY-MM-DD" per line.
 * - `cancellationPolicy`: shown on event pages and in confirmation emails; empty means not shown.
 */
export class WLStorefrontSettings extends StaticSiteModel {

  constructor() { super("storefrontSettings", "Storefront settings") }

  /** The id a new record is saved under, so there's only ever one. */
  static DOCUMENT_ID = "storefront";

  editText = "Edit settings"

  booleans = {}
  images = {}
  numbers = {
    defaultLessonCapacity: 8,
    roomCapacityTables: 8,
    roomCapacityRows: 15,
  }
  shortStrings = {
    hoursMon: "",
    hoursTue: "",
    hoursWed: "",
    hoursThu: "",
    hoursFri: "",
    hoursSat: "",
    hoursSun: "",
  }
  longStrings = {
    closedDates: "",
    cancellationPolicy: "",
  }

  /** Editor hints for ModelEditModal. */
  fieldLabels = {
    hoursMon: "Monday hours (e.g. 10:00-18:00; empty = closed)",
    hoursTue: "Tuesday hours",
    hoursWed: "Wednesday hours",
    hoursThu: "Thursday hours",
    hoursFri: "Friday hours",
    hoursSat: "Saturday hours",
    hoursSun: "Sunday hours",
    closedDates: "Closed dates (one per line, e.g. 2027-12-25)",
    cancellationPolicy: "Cancellation and refund policy (empty = not shown)",
    defaultLessonCapacity: "Default lesson capacity (spots)",
    roomCapacityTables: "Room capacity at tables",
    roomCapacityRows: "Room capacity in rows",
  }

  fillConstantExampleData() {
    for (const day of ["hoursTue", "hoursWed", "hoursThu", "hoursFri", "hoursSat"]) {
      this.shortStrings[day] = "10:00-18:00";
    }
    this.longStrings.closedDates = "2027-12-25\n2028-01-01";
    this.longStrings.cancellationPolicy = "Full refund up to 48 hours before the start time.";
    return this;
  }

  static examples = {
    default: (new WLStorefrontSettings()).fillConstantExampleData().toFirestore(),
  }

  /** Missing fields keep their defaults. With no stored record, the id is DOCUMENT_ID (so saving creates it). */
  fromFirestore(data: any) : WLStorefrontSettings {
    const s = new WLStorefrontSettings();
    const d = data || {};
    s.id = d.id || WLStorefrontSettings.DOCUMENT_ID;
    for (const key of Object.keys(s.shortStrings)) {
      s.shortStrings[key] = typeof d[key] === "string" ? d[key] : s.shortStrings[key];
    }
    for (const key of Object.keys(s.longStrings)) {
      s.longStrings[key] = typeof d[key] === "string" ? d[key] : s.longStrings[key];
    }
    for (const key of Object.keys(s.numbers)) {
      const n = d[key];
      s.numbers[key] = typeof n === "number" && Number.isFinite(n) ? n : s.numbers[key];
    }
    return s;
  }
}

/**
 * Something people book by time (WL-40), e.g. "Consultation" or "Space rental". Stored in the
 * "offerings" collection (offerings-R01). Booking them is WL-39; WL-40 only stores and lists them.
 *
 * - `price`: US dollars, optional (empty means free or "contact me"); `priceUnit`: per booking | per hour.
 * - `defaultMinutes`: default length; `usesRoom`: whether it takes the room; `active`: currently offered.
 */
export class WLOffering extends SiteModel {

  constructor() { super("offerings", "Offering") }

  booleans = {
    usesRoom: false,
    active: true,
  }
  images = {}
  numbers = {
    price: null,
    defaultMinutes: 60,
    order: null,
  }
  shortStrings = {
    name: "",
    priceUnit: "per booking",
  }
  longStrings = {
    description: "",
  }

  static PRICE_UNITS = ["per booking", "per hour"];

  /** Editor hints for ModelEditModal. */
  fieldLabels = {
    name: "Name",
    priceUnit: "Price unit (per booking or per hour)",
    description: "Description",
    price: "Price in USD (leave empty for free or \"contact me\")",
    defaultMinutes: "Default length (minutes)",
    order: "Order",
    usesRoom: "Uses the room",
    active: "Currently offered",
  }
  /** Number fields that take decimals (ModelEditModal parses the rest as whole numbers). */
  numberDecimals = {
    price: true,
  }
  shortStringOptions = {
    priceUnit: WLOffering.PRICE_UNITS,
  }

  fillConstantExampleData() {
    this.shortStrings.name = "Consultation";
    this.longStrings.description = "An hour with Heidi to plan your event or lessons.";
    this.numbers.price = 75;
    this.shortStrings.priceUnit = "per hour";
    this.numbers.defaultMinutes = 60;
    this.numbers.order = 1;
    return this;
  }

  static examples = {
    default: (new WLOffering()).fillConstantExampleData().toFirestore(),
  }

  fromFirestore(data: any) : WLOffering {
    const o = new WLOffering();
    const d = data || {};
    o.id = d.id ?? null;
    o.shortStrings.name = d.name ?? "";
    o.shortStrings.priceUnit = WLOffering.PRICE_UNITS.includes(d.priceUnit) ? d.priceUnit : "per booking";
    o.longStrings.description = d.description ?? "";
    o.numbers.price = typeof d.price === "number" && Number.isFinite(d.price) ? d.price : null;
    o.numbers.defaultMinutes = typeof d.defaultMinutes === "number" ? d.defaultMinutes : o.numbers.defaultMinutes;
    o.numbers.order = d.order ?? null;
    o.booleans.usesRoom = d.usesRoom === true;
    o.booleans.active = d.active !== false;
    return o;
  }
}
