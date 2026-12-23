// Zero-dependency booking engine validation module — PUBLIC-BOOKING-R8
// Format: runValidation() pattern (matches existing recommendation-engine.test.ts)
// Executable via: node scripts/validate-booking-engine.mjs

import { calculateCapacity, getMinutesPerChild, resolveKidsCount } from '../capacity-engine.ts';
import { calculatePricing, getTravelFee } from '../pricing-engine.ts';
import { assessEligibility } from '../eligibility.ts';

export function runValidation(): { passed: number; failed: number; failures: string[] } {
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];

  function ok(label: string, cond: boolean): void {
    if (cond) { passed++; } else { failed++; failures.push(label); }
  }
  function eq(label: string, actual: unknown, expected: unknown): void {
    ok(label, actual === expected);
  }
  function truthy(label: string, value: unknown): void {
    ok(label, Boolean(value));
  }
  function nil(label: string, value: unknown): void {
    ok(label, value === null || value === undefined);
  }

  // ── Minutes per child (DEC-R7-001..004) ─────────────────────────────────────
  eq('quick-cheek-arm: 3 min/child',  getMinutesPerChild('quick-cheek-arm'), 3);
  eq('fast-event-menu: 3 min/child',  getMinutesPerChild('fast-event-menu'), 3);
  eq('standard-party: 5 min/child',   getMinutesPerChild('standard-party'), 5);
  eq('not-sure: 5 min/child',         getMinutesPerChild('not-sure'), 5);
  eq('full-face: 6 min/child',        getMinutesPerChild('full-face'), 6);
  eq('unknown style: defaults to 5',  getMinutesPerChild('unknown'), 5);

  // ── Bucket midpoints ─────────────────────────────────────────────────────────
  eq('resolveKidsCount: actual wins', resolveKidsCount('1-10', 75), 75);
  eq('resolveKidsCount: bucket fallback 1-10', resolveKidsCount('1-10', null), 8);
  eq('resolveKidsCount: bucket fallback 40-plus', resolveKidsCount('40-plus', null), 50);
  eq('no count without a range', resolveKidsCount(null, null), null);
  eq('undecided has no midpoint', resolveKidsCount('not-sure', null), null);
  eq('unknown keys have no midpoint', resolveKidsCount('unknown', null), null);
  eq('exact count supersedes a stale undecided bucket', resolveKidsCount('not-sure', 9), 9);

  // Booked minutes are available in full, including exact fits.
  const standard = (kidsCount: number, bookedDurationMinutes: number) =>
    calculateCapacity({ kidsCount, designStyle: 'standard-party', bookedDurationMinutes });
  const example = standard(10, 60);
  eq('10 standard designs take 50 minutes', example.requiredArtistMinutes, 50);
  eq('one hour of service', example.serviceWindowMinutes, 60);
  eq('no second transition allowance', example.usableMinutesPerArtist, 60);
  eq('one artist for 10 children', example.requiredArtistCount, 1);

  for (let minutes = 60; minutes <= 480; minutes += 30) {
    const limit = minutes / 5;
    eq(`${minutes} minutes remain usable`, standard(limit, minutes).usableMinutesPerArtist, minutes);
    eq(`${limit} fit one artist`, standard(limit, minutes).requiredArtistCount, 1);
    eq(`${limit + 1} need two`, standard(limit + 1, minutes).requiredArtistCount, 2);
  }
  eq('19 children need four artists for 32 min', standard(19, 32).requiredArtistCount, 4);
  eq('zero time yields no available minutes', standard(5, 0).serviceWindowMinutes, 0);
  eq('zero time fails closed', standard(5, 0).requiredArtistCount, 99);
  eq('negative time fails closed', standard(5, -1).requiredArtistCount, 99);
  eq('nonfinite time fails closed', standard(5, Infinity).requiredArtistCount, 99);
  const c2h100qk = calculateCapacity({ kidsCount: 100, designStyle: 'quick-cheek-arm', bookedDurationMinutes: 120 });
  eq('100 kids quick 2h: requiredArtistMinutes = 300', c2h100qk.requiredArtistMinutes, 300);
  eq('100 kids quick 2h: three artists', c2h100qk.requiredArtistCount, 3);
  const c2h100std = standard(100, 120);
  eq('100 kids standard 2h: five artists', c2h100std.requiredArtistCount, 5);

  // ── Travel fee (DEC-R7-041..043) ────────────────────────────────────────────
  eq('travel 0mi: fee = 0',      getTravelFee(0).feeCents, 0);
  ok('travel 0mi: no approval',  !getTravelFee(0).requiresManualApproval);
  eq('travel 20mi: fee = 0',     getTravelFee(20).feeCents, 0);
  eq('travel 21mi: fee = 2500',  getTravelFee(21).feeCents, 2500);
  ok('travel 21mi: no approval', !getTravelFee(21).requiresManualApproval);
  eq('travel 40mi: fee = 2500',  getTravelFee(40).feeCents, 2500);
  ok('travel 40mi: no approval', !getTravelFee(40).requiresManualApproval);
  eq('travel 41mi: fee = 5000',  getTravelFee(41).feeCents, 5000);
  ok('travel 41mi: requires approval', getTravelFee(41).requiresManualApproval);
  eq('travel 60mi: fee = 5000',  getTravelFee(60).feeCents, 5000);
  ok('travel 70mi: requires approval', getTravelFee(70).requiresManualApproval);

  // ── Fixed package pricing (DEC-R7-058..061) ─────────────────────────────────
  // 1artist / 1h / one-service → $150
  const p1h1a = calculatePricing({ serviceType: 'one-service', durationMinutes: 60, artistCount: 1, travelMiles: 0 });
  eq('1h 1artist one-service: $150',            p1h1a.eventTotalCents, 15000);
  eq('1h 1artist one-service: retainer = 3000', p1h1a.retainerCents, 3000);
  eq('1h 1artist: model = fixed-package',       p1h1a.pricingModel, 'fixed-package');
  ok('1h 1artist: no manual approval',          !p1h1a.requiresManualApproval);

  // 1.5h / one-service → $215
  const p15h = calculatePricing({ serviceType: 'one-service', durationMinutes: 90, artistCount: 1, travelMiles: 0 });
  eq('1.5h one-service: $215',     p15h.eventTotalCents, 21500);
  eq('1.5h retainer: $43',         p15h.retainerCents, 4300);

  // 2h / one-service → $275
  const p2h = calculatePricing({ serviceType: 'one-service', durationMinutes: 120, artistCount: 1, travelMiles: 0 });
  eq('2h one-service: $275',       p2h.eventTotalCents, 27500);
  eq('2h retainer: $55',           p2h.retainerCents, 5500);

  // two-service 1h → $180
  const p2svc = calculatePricing({ serviceType: 'two-service', durationMinutes: 60, artistCount: 1, travelMiles: 0 });
  eq('1h two-service: $180', p2svc.eventTotalCents, 18000);

  // two-service 2h → $325
  const p2svc2h = calculatePricing({ serviceType: 'two-service', durationMinutes: 120, artistCount: 1, travelMiles: 0 });
  eq('2h two-service: $325', p2svc2h.eventTotalCents, 32500);

  // ── Hourly pricing (multi-artist or > 2h) ───────────────────────────────────
  // 3h 1artist → 3 × 15000 = $450
  const p3h1a = calculatePricing({ serviceType: 'one-service', durationMinutes: 180, artistCount: 1, travelMiles: 0 });
  eq('3h 1artist: $450 hourly',    p3h1a.eventTotalCents, 45000);
  eq('3h model: hourly',           p3h1a.pricingModel, 'hourly');
  eq('3h retainer: $90',           p3h1a.retainerCents, 9000);

  // 4h 2artists → 4 × 2 × 15000 = $1200
  const p4h2a = calculatePricing({ serviceType: 'one-service', durationMinutes: 240, artistCount: 2, travelMiles: 0 });
  eq('4h 2artists: $1200',         p4h2a.eventTotalCents, 120000);
  eq('4h 2artists retainer: $240', p4h2a.retainerCents, 24000);

  // 2h 2artists (multi-artist → hourly even at 2h) → 2 × 2 × 15000 = $600
  const p2h2a = calculatePricing({ serviceType: 'one-service', durationMinutes: 120, artistCount: 2, travelMiles: 0 });
  eq('2h 2artists: $600 hourly',   p2h2a.eventTotalCents, 60000);
  eq('2h 2artists model: hourly',  p2h2a.pricingModel, 'hourly');

  // 100kids quick 2h → 4 artists → 4 × 2 × 15000 = $1200
  const p100q2h = calculatePricing({ serviceType: 'one-service', durationMinutes: 120, artistCount: 4, travelMiles: 0 });
  eq('4artists 2h: $1200',         p100q2h.eventTotalCents, 120000);
  eq('4artists 2h retainer: $240', p100q2h.retainerCents, 24000);

  // ── Travel fee included in pricing ──────────────────────────────────────────
  // 1h 1artist + 30mi travel ($25) → $150 + $25 = $175
  const p1hT30 = calculatePricing({ serviceType: 'one-service', durationMinutes: 60, artistCount: 1, travelMiles: 30 });
  eq('1h + 30mi: $175',            p1hT30.eventTotalCents, 17500);
  eq('1h + 30mi retainer: $35',    p1hT30.retainerCents, 3500);

  // 50mi travel → manual approval
  const p50mi = calculatePricing({ serviceType: 'one-service', durationMinutes: 60, artistCount: 1, travelMiles: 50 });
  ok('50mi: requires manual approval', p50mi.requiresManualApproval);

  // ── Eligibility: instant-book ────────────────────────────────────────────────
  const capSimple = calculateCapacity({ kidsCount: 10, designStyle: 'quick-cheek-arm', bookedDurationMinutes: 90 });
  const eligSimple = assessEligibility({
    eventType: 'birthday-party', services: ['face-painting'],
    kidsCount: 10, designStyle: 'quick-cheek-arm',
    durationMinutes: 90, travelMiles: 10, capacityResult: capSimple,
  });
  eq('simple birthday: instant-book',        eligSimple.status, 'instant-book');
  truthy('simple birthday: pricing present',  eligSimple.pricing);
  ok('simple birthday: no reasons',           eligSimple.reasons.length === 0);
  for (const durationMinutes of [60, 75, 95, 119]) {
    const manual = assessEligibility({
      eventType: 'birthday-party', services: ['face-painting', 'face-gems'],
      kidsCount: 10, designStyle: 'standard-party',
      durationMinutes, travelMiles: 0, capacityResult: standard(10, durationMinutes),
    });
    eq(`${durationMinutes} minutes requires review`, manual.status, 'custom-review');
    nil('invalid or legacy duration has no pricing', manual.pricing);
  }

  // ── Eligibility: institutional event → custom-review ────────────────────────
  const capSchool = calculateCapacity({ kidsCount: 10, designStyle: 'standard-party', bookedDurationMinutes: 90 });
  const eligSchool = assessEligibility({
    eventType: 'school-event', services: ['face-painting'],
    kidsCount: 10, designStyle: 'standard-party',
    durationMinutes: 90, travelMiles: 10, capacityResult: capSchool,
  });
  eq('school event: custom-review', eligSchool.status, 'custom-review');
  ok('school event: institutional-event reason', eligSchool.reasons.includes('institutional-event'));
  nil('school event: no pricing', eligSchool.pricing);

  // corporate and festival also custom
  const capCorp = calculateCapacity({ kidsCount: 10, designStyle: 'standard-party', bookedDurationMinutes: 90 });
  eq('corporate: custom-review',
    assessEligibility({ eventType: 'corporate-family-day', services: ['face-painting'], kidsCount: 10, designStyle: 'standard-party', durationMinutes: 90, travelMiles: 0, capacityResult: capCorp }).status,
    'custom-review');
  eq('festival: custom-review',
    assessEligibility({ eventType: 'festival-community', services: ['face-painting'], kidsCount: 10, designStyle: 'standard-party', durationMinutes: 90, travelMiles: 0, capacityResult: capCorp }).status,
    'custom-review');

  // ── Eligibility: > 4 artists → custom-review ────────────────────────────────
  const eligLarge = assessEligibility({
    eventType: 'birthday-party', services: ['face-painting'],
    kidsCount: 100, designStyle: 'standard-party',
    durationMinutes: 120, travelMiles: 10, capacityResult: c2h100std,
  });
  eq('100kids std 2h: custom-review',         eligLarge.status, 'custom-review');
  ok('100kids std 2h: exceeds-max-artists',   eligLarge.reasons.includes('exceeds-max-artists'));

  // ── Eligibility: 100kids 2h quick → instant-book (3 artists ≤ max) ──────────
  const elig100qk2h = assessEligibility({
    eventType: 'birthday-party', services: ['face-painting'],
    kidsCount: 100, designStyle: 'quick-cheek-arm',
    durationMinutes: 120, travelMiles: 10, capacityResult: c2h100qk,
  });
  eq('100kids quick 2h: instant-book',         elig100qk2h.status, 'instant-book');
  eq('100kids quick 2h: 3 artists confirmed',  elig100qk2h.capacityResult.requiredArtistCount, 3);
  truthy('100kids quick 2h: pricing present',  elig100qk2h.pricing);
  eq('100kids quick 2h: $900 event total',    elig100qk2h.pricing?.eventTotalCents, 90000);
  eq('100kids quick 2h: $180 retainer',        elig100qk2h.pricing?.retainerCents, 18000);

  // ── Eligibility: > 4h → custom-review ───────────────────────────────────────
  const cap5h = calculateCapacity({ kidsCount: 20, designStyle: 'standard-party', bookedDurationMinutes: 300 });
  const elig5h = assessEligibility({
    eventType: 'birthday-party', services: ['face-painting'],
    kidsCount: 20, designStyle: 'standard-party',
    durationMinutes: 300, travelMiles: 10, capacityResult: cap5h,
  });
  eq('5h: custom-review',                   elig5h.status, 'custom-review');
  ok('5h: exceeds-max-duration reason',     elig5h.reasons.includes('exceeds-max-duration'));

  // ── Eligibility: > 40mi → custom-review ─────────────────────────────────────
  const capFar = calculateCapacity({ kidsCount: 10, designStyle: 'standard-party', bookedDurationMinutes: 90 });
  const eligFar = assessEligibility({
    eventType: 'birthday-party', services: ['face-painting'],
    kidsCount: 10, designStyle: 'standard-party',
    durationMinutes: 90, travelMiles: 50, capacityResult: capFar,
  });
  eq('50mi: custom-review',                 eligFar.status, 'custom-review');
  ok('50mi: exceeds-max-travel reason',     eligFar.reasons.includes('exceeds-max-travel'));

  // ── Eligibility: combo → custom-review ──────────────────────────────────────
  const capCombo = calculateCapacity({ kidsCount: 10, designStyle: 'standard-party', bookedDurationMinutes: 90 });
  const eligCombo = assessEligibility({
    eventType: 'birthday-party', services: ['combo'],
    kidsCount: 10, designStyle: 'standard-party',
    durationMinutes: 90, travelMiles: 10, capacityResult: capCombo,
  });
  eq('combo: custom-review',               eligCombo.status, 'custom-review');
  ok('combo: combo-service reason',         eligCombo.reasons.includes('combo-service'));

  // ── Eligibility: non-face service → custom-review ───────────────────────────
  const capBalloon = calculateCapacity({ kidsCount: 10, designStyle: 'standard-party', bookedDurationMinutes: 90 });
  const eligBalloon = assessEligibility({
    eventType: 'birthday-party', services: ['balloon-twisting'],
    kidsCount: 10, designStyle: 'standard-party',
    durationMinutes: 90, travelMiles: 10, capacityResult: capBalloon,
  });
  eq('balloon-twisting: custom-review',    eligBalloon.status, 'custom-review');

  // ── Eligibility: face-gems add-on → two-service pricing ─────────────────────
  const capGems = calculateCapacity({ kidsCount: 10, designStyle: 'quick-cheek-arm', bookedDurationMinutes: 90 });
  const eligGems = assessEligibility({
    eventType: 'birthday-party', services: ['face-painting', 'face-gems'],
    kidsCount: 10, designStyle: 'quick-cheek-arm',
    durationMinutes: 90, travelMiles: 0, capacityResult: capGems,
  });
  eq('face-gems add-on: instant-book',     eligGems.status, 'instant-book');
  eq('face-gems: two-service pricing',     eligGems.pricing?.eventTotalCents, 25500);

  // ── Eligibility: > 160 kids → custom-review ─────────────────────────────────
  const cap200 = calculateCapacity({ kidsCount: 200, designStyle: 'quick-cheek-arm', bookedDurationMinutes: 240 });
  const elig200 = assessEligibility({
    eventType: 'birthday-party', services: ['face-painting'],
    kidsCount: 200, designStyle: 'quick-cheek-arm',
    durationMinutes: 240, travelMiles: 0, capacityResult: cap200,
  });
  eq('200 kids: custom-review',            elig200.status, 'custom-review');
  ok('200 kids: exceeds-max-kids reason',  elig200.reasons.includes('exceeds-max-kids'));

  return { passed, failed, failures };
}
