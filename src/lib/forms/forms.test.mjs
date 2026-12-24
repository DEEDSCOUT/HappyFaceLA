// Run from the site root with Node 25 in permission mode. No listeners, files or network.
import assert from "node:assert/strict";
import test from "node:test";
import { requestAttempt } from "./client.ts";
import { wrapNative, SOCCER } from "./native-post.ts";
import { directFields, hireFields, HIRE, LEAD_PAGES, PACKAGES } from "./payload.ts";
import { validReceipt } from "./receipt.ts";

const origin = "https://fixture.invalid";
const good = { ok: true, received: true, persisted: true, leadId: "fixture", website_lead_id: "fixture" };
const contact = "/contact/";

function fields(source) {
  const common = {
    source_page: source, email: ["sample", "fixture.invalid"].join("@"),
    phone: ["202", "555", "01", "08"].join(""), honeypot: "",
  };
  const day = new Date(Date.now() + 45 * 86400000).toISOString().slice(0,10);
  if (source === HIRE) return new URLSearchParams({
    ...common, name: "Synthetic Example", eventDate: day, eventCity: "Fixture",
    estimatedKids: "12", consentAcknowledgement: "true", notes: "Fixture",
  });
  const data = new URLSearchParams({
    ...common, event_date: day, event_start_time: "14:00", event_city: "Fixture",
    event_type:"Fixture", consent_to_contact:"true",
  });
  if (source === PACKAGES) {
    data.set("parent_name", "Synthetic Example");
    data.set("estimated_kids", "12");
    data.set("services_primary", "Face Painting");
  } else {
    data.set("first_name", "Synthetic");
    data.set("last_name", "Example");
    data.set("estimated_guest_count", "12");
    data.append("services_requested[]", "Face Painting");
    data.append("services_requested[]", "Face Gems");
  }
  if (source === SOCCER) {
    for (const key of ["organization_venue_name","package_interest","painting_window",
      "venue_permission_confirmed","need_invoice_coi","budget_range"]) data.set(key,"Fixture");
    data.set("selected_package","Stale");
    data.append("services_requested[]","Soccer Fan Paint Bar");
  }
  return data;
}

function req(body, extra = {}) {
  const endpoint = body.get("source_page") === HIRE ? "/api/quote-request" : "/api/lead";
  return new Request(origin + endpoint, {
    method:"POST", headers: { origin, "cf-connecting-ip":"synthetic", ...extra }, body,
  });
}

for (const source of [...LEAD_PAGES, HIRE, SOCCER]) {
  test("Native maps once, preserves validation context and returns inert HTML on " + source, async () => {
    const data = fields(source);
    const form = new FormData();
    for (const [key,value] of data) form.append(key,value);
    const expected = source === HIRE ? hireFields(form) : directFields(form);
    if (source === SOCCER) {
      assert.equal(LEAD_PAGES.has(source), false);
      for (const key of ["lead_source", "campaign", "organization_venue_name", "package_interest",
        "painting_window", "venue_permission_confirmed", "need_invoice_coi"]) {
        expected[key] = String(form.get(key) ?? "").trim();
      }
      expected.selected_package = expected.package_interest;
    }
    delete expected.submittedAt;
    let calls = 0;
    const result = await wrapNative(req(data), async request => {
      calls++;
      assert.equal(request.headers.get("cf-connecting-ip"),"synthetic");
      assert.equal(request.headers.get("content-type"),"application/json");
      assert.equal(new URL(request.url).search,"");
      const payload = await request.json();
      delete payload.submittedAt;
      assert.ok(JSON.stringify(payload) === JSON.stringify(expected));
      assert.equal(payload.source_page,source);
      assert.equal(payload.landing_page,source);
      assert.equal(payload.quoteRequestIdempotencyKey,undefined);
      if (source === SOCCER) {
        assert.equal(payload.selected_package, payload.package_interest);
        assert.equal(payload.services_requested.length,3);
      }
      if (source === PACKAGES) assert.equal(payload.children_count_optional,payload.estimated_guest_count);
      if (source === HIRE) assert.equal(payload.kidsCountBucket,"11-18");
      return Response.json(good);
    });
    assert.equal(calls,1);
    assert.equal(result.status,200);
    assert.equal(result.headers.get("cache-control"),"no-store");
    assert.equal(result.headers.get("referrer-policy"),"no-referrer");
    assert.match(result.headers.get("content-security-policy"),/default-src 'none'/);
    const text = await result.text();
    assert.ok(text.includes("Request received") && !text.includes(data.get("email")) &&
      !text.includes(data.get("phone")) && !text.includes("<script"));
  });
}

test("Native rejects mismatched origins, trap, invalid consent, duplicates and oversized data", async () => {
  let calls = 0;
  const handler = async () => { calls++; return Response.json(good); };
  for (const headers of [{ origin:"null" }, { origin:"https://other.invalid" }, {"sec-fetch-site":"cross-site"}]) {
    assert.equal((await wrapNative(req(fields(contact),headers),handler)).status,403);
  }
  for (const [source,key,value] of [
    [contact,"honeypot","bot"], [contact,"consent_to_contact","false"], [contact,"event_date","invalid"],
    [contact,"source_page","/unknown/"], [HIRE,"consentAcknowledgement",""], [HIRE,"estimatedKids","0"],
    [PACKAGES,"services_primary",""], [SOCCER,"venue_permission_confirmed",""],
  ]) {
    const body = fields(source);
    body.set(key,value);
    assert.equal((await wrapNative(req(body),handler)).status,400);
  }
  const duplicate = fields(contact);
  duplicate.append("consent_to_contact","true");
  assert.equal((await wrapNative(req(duplicate),handler)).status,400);
  const large = fields(contact);
  large.set("message","x".repeat(65537));
  assert.equal((await wrapNative(req(large),handler)).status,413);
  assert.equal(calls,0);
});

test("Only a consistent persisted receipt succeeds, including recognized retries", async () => {
  for (const delta of [
    { ok:false }, { received:false }, { persisted:false }, { leadId:"" }, { leadId:" " },
    { leadId:"<unsafe>" }, { website_lead_id:"different" }, { leadId:undefined },
  ]) {
    const candidate = { ...good, ...delta };
    assert.equal(validReceipt(candidate), false);
    const result = await wrapNative(req(fields(contact)), async () => Response.json(candidate));
    assert.equal(result.status,502);
  }
  for (const status of [202,409,429,503]) {
    const result = await wrapNative(req(fields(contact)), async () => Response.json(good,{ status }));
    assert.equal(result.status,status===202 ? 502 : status);
  }
  const result = await wrapNative(req(fields(contact)), async () => {throw new Error("sensitive");});
  assert.equal(result.status,502);
  assert.ok(!(await result.text()).includes("sensitive"));
  assert.ok(validReceipt({...good,duplicate:true}));
});

test("JSON request and response pass through intact", async () => {
  const request = new Request(origin+"/api/lead", {method:"POST",headers:{"content-type":"application/json"},body:"{}"});
  const reply = Response.json({ok:false}, {status:400});
  const result = await wrapNative(request, async incoming => {
    assert.equal(incoming,request);
    assert.equal(incoming.bodyUsed,false);
    return reply;
  });
  assert.equal(result,reply);
});

test("Unchanged retry retains its key, edits and completed inquiries start fresh", async () => {
  const attempt = requestAttempt();
  const same = { eventCity:"Fixture", submittedAt:"before" };
  const key = await attempt.key(same);
  assert.match(key,/^qrq_[a-z0-9-]{16,90}$/);
  assert.equal(await attempt.key({ ...same, submittedAt:"after", utm_source:"new" }), key);
  const changed = { ...same, eventCity:"Other" };
  const next = await attempt.key(changed);
  assert.notEqual(next,key);
  attempt.complete();
  assert.notEqual(await attempt.key(changed), next);
});

test('An unacknowledged attempt survives reload without storing raw form values', async () => {
  const store = new Map();
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: {
      setItem(key, value) { store.set(key, value); },
      getItem(key) { return store.get(key) ?? null; },
      removeItem(key) { store.delete(key); },
    },
  });
  try {
    const form = { message: 'synthetic body only', submittedAt: 'before' };
    const first = await requestAttempt().key(form);
    assert.equal(store.size, 1);
    assert(!JSON.stringify([...store]).includes('synthetic body only'));
    const retry = requestAttempt();
    assert.equal(await retry.key({...form, submittedAt:'later'}), first);
    retry.complete();
    assert.equal(store.size, 0);
    assert.notEqual(await requestAttempt().key(form), first);
  } finally {
    if (saved) Object.defineProperty(globalThis, 'sessionStorage', saved);
    else delete globalThis.sessionStorage;
  }
});
