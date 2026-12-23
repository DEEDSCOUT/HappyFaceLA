// Dependency-free recommendation engine validation module
// Previous format: vitest test suite (vitest not installed — add `npm i -D vitest` to restore)
// Current format: zero-dependency TypeScript — type-checked by `npm run astro -- check`
// Executable proof: scripts/validate-wizard-recommendation.mjs (run with `node`, no dependencies)
//
// Coverage:
//   - All 30 duration matrix cells (6 kids buckets × 5 design styles)
//   - All 5 custom quote trigger conditions
//   - Conflict warning: fire and no-fire conditions
//   - computeRecommendation: fast-quote and custom-quote paths
//   - customQuoteTrigger: internal only — not in sellingCopy or customQuoteCopy

import {
  getRecommendedDuration,
  isCustomQuotePath,
  getConflictWarning,
  computeRecommendation,
  formatDurationLabel,
} from '../recommendation-engine.ts';
import { LONG_WINDOWS, SHORT_WINDOWS, type WizardAnswers } from '../types.ts';
import { validateStep } from '../validation.ts';

function makeAnswers(overrides: Partial<WizardAnswers> = {}): WizardAnswers {
  return {
    eventType: 'birthday-party',
    services: ['face-painting'],
    kidsCountBucket: '11-18',
    designStyle: 'standard-party',
    selectedDurationOption: 90,
    eventDate: '2026-09-15',
    eventTime: '14:00',
    eventCity: 'Los Angeles',
    venueName: '',
    specialRequests: '',
    firstName: 'Jane',
    lastName: 'Smith',
    email: 'jane@example.com',
    phone: '',
    preferredContactMethod: 'any',
    ...overrides,
  };
}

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
    ok(label, value === null);
  }
  function contains(label: string, value: string | null, needle: string): void {
    ok(label, typeof value === 'string' && value.includes(needle));
  }
  function notContains(label: string, value: string | null | undefined, needle: string): void {
    ok(label, !(typeof value === 'string' && value.includes(needle)));
  }

  // ── formatDurationLabel ──────────────────────────────────────────────────
  eq('formatDurationLabel(60)', formatDurationLabel(60), '1 hour');
  eq('formatDurationLabel(90)', formatDurationLabel(90), '1.5 hours');
  eq('formatDurationLabel(120)', formatDurationLabel(120), '2 hours');
  eq("formatDurationLabel('custom')", formatDurationLabel('custom'), 'Custom plan');
  eq('formatDurationLabel(null)', formatDurationLabel(null), 'Not selected');

  // ── Duration matrix: 30 cells (6 kids buckets × 5 design styles) ────────
  // kids: 1-10
  eq('1-10 × quick-cheek-arm → 90',   getRecommendedDuration('1-10', 'quick-cheek-arm'), 90);
  eq('1-10 × standard-party → 90',    getRecommendedDuration('1-10', 'standard-party'), 90);
  eq('1-10 × full-face → 90',         getRecommendedDuration('1-10', 'full-face'), 90);
  eq('1-10 × fast-event-menu → 90',   getRecommendedDuration('1-10', 'fast-event-menu'), 90);
  eq('1-10 × not-sure → 90',          getRecommendedDuration('1-10', 'not-sure'), 90);
  // kids: 11-18
  eq('11-18 × quick-cheek-arm → 90',  getRecommendedDuration('11-18', 'quick-cheek-arm'), 90);
  eq('11-18 × standard-party → 90',   getRecommendedDuration('11-18', 'standard-party'), 90);
  eq('11-18 × full-face → 120',       getRecommendedDuration('11-18', 'full-face'), 120);
  eq('11-18 × fast-event-menu → 90',  getRecommendedDuration('11-18', 'fast-event-menu'), 90);
  eq('11-18 × not-sure → 90',         getRecommendedDuration('11-18', 'not-sure'), 90);
  // kids: 19-25
  eq('19-25 × quick-cheek-arm → 90',  getRecommendedDuration('19-25', 'quick-cheek-arm'), 90);
  eq('19-25 × standard-party → 120',  getRecommendedDuration('19-25', 'standard-party'), 120);
  eq('19-25 × full-face → 120',       getRecommendedDuration('19-25', 'full-face'), 120);
  eq('19-25 × fast-event-menu → 90',  getRecommendedDuration('19-25', 'fast-event-menu'), 90);
  eq('19-25 × not-sure → 120',        getRecommendedDuration('19-25', 'not-sure'), 120);
  // kids: 26-40
  eq('26-40 × quick-cheek-arm → 120', getRecommendedDuration('26-40', 'quick-cheek-arm'), 120);
  eq('26-40 × standard-party → 120',  getRecommendedDuration('26-40', 'standard-party'), 120);
  eq("26-40 × full-face → 'custom'",  getRecommendedDuration('26-40', 'full-face'), 'custom');
  eq('26-40 × fast-event-menu → 120', getRecommendedDuration('26-40', 'fast-event-menu'), 120);
  eq('26-40 × not-sure → 120',        getRecommendedDuration('26-40', 'not-sure'), 120);
  // kids: 40-plus (all custom)
  eq("40-plus × quick-cheek-arm → 'custom'",  getRecommendedDuration('40-plus', 'quick-cheek-arm'), 'custom');
  eq("40-plus × standard-party → 'custom'",   getRecommendedDuration('40-plus', 'standard-party'), 'custom');
  eq("40-plus × full-face → 'custom'",        getRecommendedDuration('40-plus', 'full-face'), 'custom');
  eq("40-plus × fast-event-menu → 'custom'",  getRecommendedDuration('40-plus', 'fast-event-menu'), 'custom');
  eq("40-plus × not-sure → 'custom'",         getRecommendedDuration('40-plus', 'not-sure'), 'custom');
  // kids: not-sure
  eq('not-sure × quick-cheek-arm → null',  getRecommendedDuration('not-sure', 'quick-cheek-arm'), null);
  eq('not-sure × standard-party → null',   getRecommendedDuration('not-sure', 'standard-party'), null);
  eq('not-sure × full-face → null',       getRecommendedDuration('not-sure', 'full-face'), null);
  eq('not-sure × fast-event-menu → null',  getRecommendedDuration('not-sure', 'fast-event-menu'), null);
  eq('not-sure × not-sure → null',         getRecommendedDuration('not-sure', 'not-sure'), null);
  // null inputs
  nil('null kidsCount → null', getRecommendedDuration(null, 'standard-party'));
  nil('null designStyle → null', getRecommendedDuration('11-18', null));

  // ── Custom quote triggers: 5 conditions ─────────────────────────────────
  const t1 = isCustomQuotePath(makeAnswers({ kidsCountBucket: '40-plus' }));
  eq('40-plus → isCustom', t1.isCustom, true);
  eq('40-plus → reason large-event', t1.reason, 'large-event');

  const t2 = isCustomQuotePath(makeAnswers({ eventType: 'school-event' }));
  eq('school-event → isCustom', t2.isCustom, true);
  eq('school-event → reason institutional-event', t2.reason, 'institutional-event');

  eq('corporate-family-day → isCustom',
    isCustomQuotePath(makeAnswers({ eventType: 'corporate-family-day' })).isCustom, true);
  eq('festival-community → isCustom',
    isCustomQuotePath(makeAnswers({ eventType: 'festival-community' })).isCustom, true);

  const t3 = isCustomQuotePath(makeAnswers({ services: ['combo'] }));
  eq('combo → isCustom', t3.isCustom, true);
  eq('combo → reason combo-service', t3.reason, 'combo-service');

  const t4 = isCustomQuotePath(makeAnswers({ services: ['face-painting', 'balloon-twisting'] }));
  eq('multiple-services → isCustom', t4.isCustom, true);
  eq('multiple-services → reason', t4.reason, 'multiple-services');

  const t5 = isCustomQuotePath(makeAnswers({ designStyle: 'full-face', kidsCountBucket: '26-40' }));
  eq('full-face + 26-40 → isCustom', t5.isCustom, true);
  eq('full-face + 26-40 → reason full-face-large-group', t5.reason, 'full-face-large-group');

  const tNo = isCustomQuotePath(makeAnswers());
  eq('birthday + face-painting + 11-18 + standard → not custom', tNo.isCustom, false);

  // ── Conflict warning ─────────────────────────────────────────────────────
  const w1 = getConflictWarning(60, 90, '11–18 children', '1 hour', '1.5 hours');
  truthy('conflict warning fires when selected < recommended', w1);
  contains('conflict warning contains kids label', w1, '11–18 children');
  contains('conflict warning contains selected label', w1, '1 hour');
  contains('conflict warning contains recommended label', w1, '1.5 hours');
  nil('no warning when selected === recommended',
    getConflictWarning(90, 90, 'your group', '1.5 hours', '1.5 hours'));
  nil('no warning when selected > recommended',
    getConflictWarning(120, 90, 'your group', '2 hours', '1.5 hours'));
  nil("no warning when recommended is 'custom'",
    getConflictWarning(120, 'custom', 'your group', '2 hours', 'Custom plan'));
  nil('no warning when selected is null',
    getConflictWarning(null, 90, 'your group', 'Not selected', '1.5 hours'));

  // ── computeRecommendation — fast-quote path ──────────────────────────────
  const fq = computeRecommendation(makeAnswers());
  eq('fast-quote: branch', fq.branch, 'fast-quote');
  eq('fast-quote: recommendedDuration', fq.recommendedDuration, 90);
  truthy('fast-quote: sellingCopy set', fq.sellingCopy);
  nil('fast-quote: customQuoteCopy null', fq.customQuoteCopy);

  // ── computeRecommendation — custom-quote path ────────────────────────────
  const cq = computeRecommendation(makeAnswers({ kidsCountBucket: '40-plus' }));
  eq('custom-quote: branch', cq.branch, 'custom-quote');
  truthy('custom-quote: customQuoteCopy set', cq.customQuoteCopy);
  eq('custom-quote: sellingCopy empty string', cq.sellingCopy, '');

  // ── customQuoteTrigger: internal only ────────────────────────────────────
  // Must be set in state but must NOT appear in any customer-facing copy field.
  const cqt = computeRecommendation(makeAnswers({ kidsCountBucket: '40-plus' }));
  eq('customQuoteTrigger value is large-event', cqt.customQuoteTrigger, 'large-event');
  notContains('customQuoteTrigger not in sellingCopy', cqt.sellingCopy, 'large-event');
  notContains('customQuoteTrigger not in customQuoteCopy', cqt.customQuoteCopy, 'large-event');

  // Exact counts take precedence over the range, including exact-fit windows.
  const forCount = (kidsCountActual: number) => computeRecommendation(makeAnswers({
    services: ['face-painting', 'face-gems'],
    kidsCountBucket: '1-10',
    kidsCountActual,
  })).recommendedDuration;
  eq('standard plus gems: 10 children start at 90 minutes', forCount(10), 90);
  eq('12 children still start at 90 minutes', forCount(12), 90);
  eq('13 children fit in 90 minutes', forCount(13), 90);
  eq('18 fit in 90 minutes', forCount(18), 90);
  eq('19 move to two hours', forCount(19), 120);
  eq('more than 40 still need review', forCount(41), 'custom');
  eq('10 full-face designs start at 90 minutes', getRecommendedDuration('1-10', 'full-face', 10), 90);
  eq('11 full-face designs fit the minimum', getRecommendedDuration('11-18', 'full-face', 11), 90);
  eq('unknown exact count preserves range recommendation', getRecommendedDuration('11-18', 'standard-party'), 90);
  eq('painting plus gems is one timing model',
    isCustomQuotePath(makeAnswers({ services: ['face-painting', 'face-gems'] })).reason, null);
  eq('the add-on may come first', getRecommendedDuration('11-18', 'standard-party', 12,
    ['face-gems', 'face-painting']), 90);
  for (const services of [['face-painting', 'balloon-twisting'], ['combo'], ['not-sure'], ['face-gems']] as const) {
    const plan = computeRecommendation(makeAnswers({ services: [...services], kidsCountActual: 35 }));
    eq(`${services} needs a custom quote`, plan.branch, 'custom-quote');
    nil(`${services} receives no painting duration`, plan.recommendedDuration);
  }
  for (const selectedDurationOption of [60, 'long', 'custom', null] as const) {
    const answers = makeAnswers({ selectedDurationOption });
    const validation = validateStep(5, answers);
    eq(`${selectedDurationOption} is not a service window`, validation.valid, false);
    eq('focus goes to the service window', validation.firstField, 'selectedDurationOption');
    nil('no calculated recommendation', computeRecommendation(answers).recommendedDuration);
  }
  for (const selectedDurationOption of [...SHORT_WINDOWS, ...LONG_WINDOWS, 'undecided', 'over-8'] as const) {
    ok(`${selectedDurationOption} is selectable`, validateStep(5, makeAnswers({ selectedDurationOption })).valid);
  }
  eq('all half-hour windows from 90 through 480', [...SHORT_WINDOWS, ...LONG_WINDOWS].join(','),
    Array.from({ length: 14 }, (_, index) => 90 + 30 * index).join(','));
  eq('short half-hour display', formatDurationLabel(150), '2.5 hours');
  eq('first invalid event field', validateStep(6, makeAnswers({ eventTime: '', eventCity: '' })).firstField, 'eventTime');
  eq('first invalid contact field', validateStep(8, makeAnswers({ email: '', preferredContactMethod: null })).firstField, 'email');

  const pending = computeRecommendation(makeAnswers({kidsCountBucket: 'not-sure', kidsCountActual: null}));
  eq('unknown count uses a custom plan', pending.customQuoteTrigger, 'child-count-unknown');
  eq('unknown count gives no duration recommendation', pending.recommendedDuration, null);
  for (const minutes of LONG_WINDOWS) {
    const long = computeRecommendation(makeAnswers({selectedDurationOption: minutes}));
    eq('long window label ' + minutes, formatDurationLabel(minutes), (minutes / 60) + ' hours');
    eq('long window review ' + minutes, long.customQuoteTrigger, 'long-window');
    eq('long window gets no numeric default ' + minutes, long.recommendedDuration, null);
  }
  for (const selectedDurationOption of ['undecided', 'over-8'] as const) {
    const deferred = computeRecommendation(makeAnswers({selectedDurationOption}));
    eq(selectedDurationOption + ' is a custom quote', deferred.branch, 'custom-quote');
    eq(selectedDurationOption + ' never defaults', deferred.recommendedDuration, null);
    eq(selectedDurationOption + ' has no timing conflict', deferred.conflictWarning, null);
  }
  for (const change of [
    { kidsCountBucket: '40-plus' }, { eventType: 'school-event' }, { services: ['combo'] },
    { services: ['face-painting', 'balloon-twisting'] }, { designStyle: 'full-face', kidsCountBucket: '26-40' },
    { selectedDurationOption: 60 }, { selectedDurationOption: 'undecided' }, { selectedDurationOption: 'over-8' },
    { kidsCountBucket: 'not-sure' }, { services: ['not-sure'] },
  ] satisfies Partial<WizardAnswers>[]) {
    const plan = computeRecommendation(makeAnswers(change));
    const reason = plan.customQuoteTrigger;
    truthy('custom plan has review reason', reason);
    if (reason) notContains('review reason stays internal', plan.customQuoteCopy, reason);
  }

  return { passed, failed, failures };
}
