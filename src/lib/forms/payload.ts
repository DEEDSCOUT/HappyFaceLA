// Keep native form posts and enhanced submissions on the same field mapping.
// No arbitrary field names, query strings or file values pass through this adapter.
type Fields = Pick<FormData, "get" | "getAll" | "has">;
const text = (data: Fields, key: string) => String(data.get(key) ?? "").trim();

export const HIRE = "/hire-face-painter-los-angeles/";
export const SOCCER = "/soccer-fan-face-painting-los-angeles/";
export const PACKAGES = "/packages/";
export const LEAD_PAGES = new Set([
  "/contact/", "/pricing/", "/kids-birthday-party-entertainment-los-angeles/", SOCCER, PACKAGES,
  "/corporate-event-face-painting-los-angeles/", "/school-festival-face-painting-los-angeles/",
  "/plan-my-party/", // The standard form remains usable before the planner initializes.
]);

export function directFields(data: Fields): Record<string, unknown> {
  const source = text(data, "source_page");
  const payload: Record<string, unknown> = {
    source_page: source,
    landing_page: source,
    consent_to_contact: text(data, "consent_to_contact") === "true",
    honeypot: text(data, "honeypot"),
  };
  for (const key of [
    "phone", "email", "event_date", "event_start_time", "event_city", "event_type",
    "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "fbclid", "msclkid",
  ]) payload[key] = text(data, key);
  for (const key of ["gclid", "gbraid", "wbraid"]) payload[key] = data.get(key) || null;

  if (source === PACKAGES) {
    const names = text(data, "parent_name").split(/\s+/);
    const service = text(data, "services_primary");
    const notes = text(data, "message");
    const kids = text(data, "estimated_kids");
    return {
      ...payload,
      first_name: names.length > 1 ? names.slice(0, -1).join(" ") : names[0],
      last_name: names.length > 1 ? names[names.length - 1] : "",
      estimated_guest_count: kids,
      children_count_optional: kids,
      services_requested: service ? [service] : [],
      budget_range: "",
      message: [
        service ? `Services wanted: ${service}` : "",
        notes ? `Party theme / notes: ${notes}` : "",
      ].filter(Boolean).join("\n\n"),
      lead_source: text(data, "utm_source").toLowerCase() === "yelp" ? "yelp" : "",
      source_path: source,
    };
  }
  for (const key of [
    "first_name", "last_name", "event_address_or_cross_streets_optional", "estimated_guest_count",
    "children_count_optional", "budget_range", "message",
  ]) payload[key] = text(data, key);
  payload.services_requested = data.getAll("services_requested[]").map(v => String(v).trim()).filter(Boolean);
  if (source === SOCCER) {
    for (const key of [
      "lead_source", "campaign", "organization_venue_name", "package_interest",
      "painting_window", "venue_permission_confirmed", "need_invoice_coi",
    ]) payload[key] = text(data, key);
    // Native submissions do not run the synchronizer for the hidden package field.
    payload.selected_package = payload.package_interest;
  }
  return payload;
}

export function hireFields(data: Fields): Record<string, unknown> {
  const [firstName, ...rest] = text(data, "name").split(/\s+/);
  const count = Number(text(data, "estimatedKids"));
  return {
    eventType: "birthday-party",
    services: ["face-painting"],
    kidsCountBucket: count <= 10 ? "1-10" : count <= 18 ? "11-18" : count <= 25 ? "19-25" :
      count <= 40 ? "26-40" : "40-plus",
    kidsCountActual: count,
    designStyle: "not-sure",
    selectedDurationMinutes: null,
    recommendedDurationMinutes: null,
    branch: "custom-quote",
    eventDate: text(data, "eventDate") || null,
    eventTime: null,
    eventCity: text(data, "eventCity"),
    venueName: null,
    travelMiles: null,
    firstName,
    lastName: rest.join(" ") || "Not provided",
    email: text(data, "email"),
    phone: text(data, "phone"),
    specialRequests: text(data, "notes") || null,
    quoteOutcome: "hire-face-painter-availability-request",
    consentAcknowledgement: text(data, "consentAcknowledgement") === "true",
    lookbook_inspirations: [],
    wizardVersion: "hire-face-painter-landing-v1",
    submittedAt: new Date().toISOString(),
    preferredContactMethod: "any",
    landing_page: HIRE,
    source_page: HIRE,
  };
}
