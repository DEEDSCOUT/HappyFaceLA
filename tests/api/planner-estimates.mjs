// node --permission --allow-fs-read=. tests/api/planner-estimates.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createDb } from '../../scripts/phase2a-db.mjs';
import { createAdminSlot } from '../../src/lib/booking/availability-store.ts';
import { validateAvailabilityLookupRequest } from '../../src/lib/booking/availability-validation.ts';
import { onRequestPost as eligibility } from '../../functions/api/booking-eligibility.ts';
import { onRequest as checkout } from '../../functions/api/create-checkout-session.ts';
import { onRequest as quote } from '../../functions/api/quote-request.ts';

assert.equal(process.permission?.has('net'), false, 'Run with Node network permission denied');
const db = createDb();
db.sql.exec(readFileSync(new URL('../../migrations/d1/0001_d1_availability_source.sql', import.meta.url), 'utf8'));

async function call(handler, body, database = db, expectedStatus = 200) {
  const path = handler === quote ? 'quote-request' : 'booking-eligibility';
  const request = new Request('https://planner.invalid/api/' + path, {
    method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' },
  });
  const response = await handler({ request, env: { AVAILABILITY_D1: database } });
  assert.equal(response.status, expectedStatus);
  return response.json();
}

async function seed(body, status, overrides = {}) {
  const { eventDate, startTime, endTime, services, serviceComboKey, travelZone } =
    validateAvailabilityLookupRequest(body).value;
  const created = await createAdminSlot(db, {
    eventDate, startTime, endTime, serviceIds: services, serviceComboKey, travelZone,
    timezone: 'America/Los_Angeles', capacityUnitsTotal: 2, status, ...overrides,
  }, 'fixture');
  assert.ok(created.ok);
}

if (process.argv.includes('--browser')) {
  // Only the intercepted synthetic browser uses this in-memory pipe.
  const { body, blocked, submitting } = JSON.parse(readFileSync(0, 'utf8'));
  if (blocked) await seed(body, 'blocked');
  const result = await call(submitting ? quote : eligibility, body);
  if (submitting) {
    assert.equal(body.branch, 'custom-quote');
    assert.equal(body.quoteOutcome, 'custom-quote-required');
    assert.equal(db.sql.prepare("SELECT count(*) n FROM website_intake WHERE dispatch_state='disabled'").get().n, 1);
  }
  process.stdout.write(JSON.stringify(result));
} else {
  const plan = {
    eventDate: '2035-06-20', startTime: '14:00', services: ['face-painting'], eventType: 'birthday-party',
    kidsCountBucket: '19-25', kidsCountActual: 25, durationMinutes: 120, designStyle: 'standard-party', travelMiles: 30,
  };
  async function check(body, status, cents, database = db) {
    const result = await call(eligibility, body, database);
    assert.equal(result.availability.status, status);
    assert.equal(result.availability.canEstimate, cents !== null);
    assert.equal(result.pricing === null ? null : result.pricing.eventTotalCents, cents);
    if (status !== 'confirmed') {
      assert.equal(result.availability.paymentAllowed, false);
      assert.equal(result.availability.safeSlotId, undefined);
    }
    return result.capacityResult.requiredArtistCount;
  }
  assert.equal(await check(plan, 'unknown', 62500), 2);
  assert.equal(await check({ ...plan, kidsCountActual: 24 }, 'unknown', 30000), 1);
  const single = { ...plan, kidsCountBucket: '1-10', kidsCountActual: 10, travelMiles: 0 };
  const birthday = { ...single, services: ['face-painting', 'face-gems'], durationMinutes: 90 };
  assert.equal(await check(birthday, 'unknown', 25500), 1);
  const uncertain = { ...birthday, kidsCountBucket: 'not-sure', kidsCountActual: null };
  let lookedUp = false;
  const noLookup = { prepare() { lookedUp = true; throw new Error('unexpected lookup'); } };
  for (const request of [uncertain, { ...uncertain, durationMinutes: 330 },
    { ...birthday, durationMinutes: 60 }, { ...plan, services: ['face-painting', 'balloon-twisting'] },
    { ...plan, services: ['combo'] }, { ...plan, services: ['not-sure'] }]) {
    const manual = await call(eligibility, request, noLookup);
    assert.equal(manual.status, 'custom-review');
    assert.equal(manual.pricing, null);
    assert.equal(manual.capacityResult.requiredArtistCount, null);
    assert.equal(manual.capacityResult.serviceWindowMinutes, request.durationMinutes);
    assert.equal(manual.availability.canEstimate, false);
    assert.equal(manual.availability.paymentAllowed, false);
  }
  for (const durationMinutes of [30, 61, 89, 100, 301, 490]) {
    await call(eligibility, { ...birthday, durationMinutes }, noLookup, 400);
  }
  assert.equal(await check({ ...birthday, durationMinutes: 330 }, 'unknown', null, noLookup), 1);
  const midnight = { ...birthday, startTime: '16:00', durationMinutes: 480 };
  assert.equal(await check(midnight, 'unknown', null, noLookup), 1);
  await call(eligibility, { ...midnight, endTime: '24:00' }, noLookup, 400);
  assert.equal(await check({ ...single, startTime: '22:00' }, 'unknown', null, noLookup), 1);
  assert.equal(lookedUp, false);
  assert.equal(await check({ ...uncertain, kidsCountActual: 10 }, 'unknown', 25500), 1);
  assert.equal(await check({ ...birthday, kidsCountActual: 12 }, 'unknown', 25500), 1);
  assert.equal(await check({ ...birthday, kidsCountActual: 18 }, 'unknown', 25500), 1);
  assert.equal(await check({ ...birthday, kidsCountActual: 19 }, 'unknown', 45000), 2);
  assert.equal(await check(single, 'unknown', 27500), 1);
  await check({ ...plan, eventType: 'school-event' }, 'unknown', null);
  await check({ ...plan, startTime: null }, 'unknown', null);
  await check(plan, 'unknown', null, null);
  await check(plan, 'unknown', null, { prepare: () => ({ bind: () => ({ all: () => ({ success: false, results: [] }) }) }) });
  await seed(plan, 'blocked');
  await check(plan, 'unavailable', null);
  await check({ ...plan, startTime: '16:00' }, 'unknown', 62500);
  await check(single, 'unknown', 27500); // different travel zone
  await seed(single, 'unavailable');
  await check(single, 'unavailable', null);
  db.sql.exec("UPDATE availability_slots SET status='open', capacity_units_total=1");
  await check(plan, 'unavailable', null); // insufficient capacity
  await check(single, 'confirmed', 27500);
  await check({ ...single, durationMinutes: 180 }, 'unavailable', null); // same start, slot ends too early
  await check({ ...single, durationMinutes: 180, endTime: '16:00' }, 'unknown', null);
  await check({ ...single, durationMinutes: 90 }, 'confirmed', 21500);
  await seed(single, 'blocked', { startTime: '00:00', endTime: '23:59' });
  await check(single, 'unavailable', null); // scoped blackout overrides the open row
  const other = { ...single, services: ['face-painting', 'face-gems'], travelMiles: 30 };
  await check(other, 'unknown', 35000); // ordinary all-day block stays scoped
  await seed(other, 'open');
  await check(other, 'confirmed', 35000);
  await seed(single, 'blocked', { startTime: '08:00', endTime: '09:00', blockedReasonCode: 'date-blackout' });
  await check(other, 'unavailable', null); // different time, service combination and zone
  await check({ ...other, eventDate: '2035-06-21' }, 'unknown', 35000);
  db.sql.exec("UPDATE availability_slots SET status='unavailable' WHERE blocked_reason_code='date-blackout'");
  await check(other, 'unavailable', null);
  db.sql.exec("UPDATE availability_slots SET status='open' WHERE blocked_reason_code='date-blackout'");
  await check(other, 'confirmed', 35000); // a stale reason on an open row is not a blackout
  const closed = await checkout();
  assert.equal(closed.status, 503);
  assert.equal(closed.headers.has('location'), false);
  assert.equal((await closed.json()).checkoutUrl, undefined);
  assert.equal(db.sql.prepare('SELECT count(*) n FROM slot_holds').get().n, 0);
  console.log('PASS planner estimates, blackout precedence, failed reads and Checkout quarantine');
}
db.sql.close();
