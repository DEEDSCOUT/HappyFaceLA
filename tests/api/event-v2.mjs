import assert from 'node:assert/strict';
import test from 'node:test';
import { availableCoverage } from '../../src/components/intake/view.ts';
import { normalizeEventDate } from '../../src/components/intake/event-date.ts';
import { CAPACITY_POLICY } from '../../src/lib/booking/capacity-policy.ts';
import {
  fullServiceCount, parseEventAttendance, parseEventLocation, parseEventServices, parseEventV2,
  parseEventWindow, projectEventV2, validateSelection,
} from '../../src/lib/forms/event-v2.ts';

const services = ['face-painting', 'balloon-twisting', 'glitter-tattoos', 'henna'];
const base = {
  eventType: 'birthday-party', services: services.slice(0, 1),
  eventDate: '2032-02-29', startTime: '12:00', endTime: '14:00', timeUnsure: false,
  locationMode: 'zip_only', city: 'Los Angeles', zip: '90012', venueName: '', street: '', state: '',
  countMode: 'exact', children: 40, allServices: 'yes', staffingModel: 'multi_skill',
};
const parse = changes => parseEventV2({ ...base, ...changes });
const project = changes => projectEventV2(parse(changes));
const invalid = changes => assert.throws(() => parse(changes));

test('Plan My Party fits the requested hour without offering extra time for eight', () => {
  for (const group of [['face-painting'], ['face-painting', 'face-gems'], services.slice(0, 2)]) {
    const e = parse({ services: group, children: 8, endTime: '13:00' });
    const p = availableCoverage(e, true);
    assert.equal(p.bookingMinutes, 60);
    assert.deepEqual(p.options, [{ id: 'recommended', artists: 1, minutes: 60,
      capacity: group.includes('balloon-twisting') ? 8 : 12, endTime: '13:00' }]);
    assert.deepEqual(availableCoverage(e, false), projectEventV2(e));
    assert.deepEqual(availableCoverage(e, false).options.map(op => op.id), ['recommended']);
    const shorter = { ...e, children: 3, endTime: '12:45' };
    assert.deepEqual(availableCoverage(shorter, true).options.map(op => op.id), ['recommended']);
    assert.equal(availableCoverage(shorter, false).options[1].id, 'flexible');
  }
});

test('thirty in one hour keeps the requested end for full and limited coverage', () => {
  for (const [count, artists, seats, longerArtists] of [[1, 3, 12, 2], [2, 4, 8, 3], [3, 5, 6, 3]]) {
    const e = parse({ services: services.slice(0, count), children: 30, endTime: '13:00' });
    const options = availableCoverage(e, true).options;
    assert.deepEqual(options, [
      { id: 'recommended', artists, minutes: 60, capacity: seats * artists, endTime: '13:00' },
      { id: 'limited', artists: 1, minutes: 60, capacity: seats, endTime: '13:00' },
      { id: 'flexible', artists: longerArtists, minutes: 90, capacity: longerArtists * [0, 18, 12, 10][count], endTime: '13:30' },
    ]);
    for (const option of options) assert.equal(validateSelection(e, option.id), option.id);
  }
});

test('planner estimates switch at actual capacity for every quarter hour and supported rate', () => {
  for (const [count, rate] of [[1, 5], [2, 7], [3, 9]]) {
    for (let minutes = 15; minutes <= 480; minutes += 15) {
      const endTime = [12 + Math.floor(minutes / 60), minutes % 60].map(n => String(n).padStart(2, '0')).join(':');
      const seats = Math.floor(minutes / rate);
      for (const children of [seats, seats + 1]) {
        const e = parse({ children, countMode: 'approximate', services: services.slice(0, count), endTime });
        const p = availableCoverage(e, true);
        assert.equal(p.options[0].artists, children === seats ? 1 : 2);
        assert.equal(p.options[0].endTime, endTime);
        if (children === seats) assert.deepEqual(p.options.map(o => o.id), ['recommended']);
        else assert.deepEqual(p, projectEventV2(e));
      }
    }
  }
});

test('manual estimates and late windows never invent coverage or an overnight extension', () => {
  for (const changes of [{ countMode: 'unsure', children: null }, { timeUnsure: true, startTime: '', endTime: '' },
    { services: ['not-sure'] }, { services }, { children: 201 }, { endTime: '20:15' }]) {
    const p = availableCoverage(parse(changes), true);
    assert.ok(p.reviewReason);
    assert.deepEqual(p.options.map(o => o.id), ['manual']);
  }
  const e = parse({ startTime: '22:00', endTime: '23:30', children: 30 });
  assert.deepEqual(availableCoverage(e, true).options.map(o => o.id), ['recommended', 'limited']);
});

test('native and manually typed event dates use the same ISO calendar day', () => {
  for (const raw of ['11/25/2027', ' 11/25/2027 ', '11252027', '2027-11-25']) {
    assert.equal(normalizeEventDate(raw), '2027-11-25');
    assert.equal(parse({ eventDate: normalizeEventDate(raw) }).eventDate, '2027-11-25');
  }
  assert.equal(normalizeEventDate('2/9/2028'), '2028-02-09');
  assert.equal(normalizeEventDate('02/29/2028'), '2028-02-29');
  for (const raw of ['', '11/25/27', '02/29/2027', '04/31/2028', '2027-02-29', '25/11/2027', '11/25/2027x']) {
    assert.equal(normalizeEventDate(raw), '');
  }
  invalid({ eventDate: '11/25/2027' });
});

test('quarter hours retain the requested times across noon, short and non-rounded windows', () => {
  for (const [startTime, endTime, minutes] of [
    ['08:15','09:45',90], ['11:45','13:15',90], ['22:45','23:30',45], ['07:15','09:00',105],
  ]) {
    const event = parse({ startTime, endTime });
    assert.deepEqual([event.startTime, event.endTime], [startTime, endTime]);
    assert.equal(projectEventV2(event).requestedMinutes, minutes);
  }
  invalid({startTime:'09:45',endTime:'09:15'});
});

test('half-hour selections preserve the exact requested window across noon and at both limits', () => {
  for (const [startTime, endTime, minutes] of [
    ['07:00', '07:30', 30], ['11:30', '12:30', 60], ['14:00', '16:30', 150], ['23:00', '23:30', 30],
  ]) {
    const event = parse({ startTime, endTime });
    assert.deepEqual([event.startTime, event.endTime], [startTime, endTime]);
    assert.equal(projectEventV2(event).requestedMinutes, minutes);
  }
  invalid({ startTime: '', endTime: '' });
  invalid({ startTime: '14:30', endTime: '14:00' });
  assert.equal(project({ timeUnsure: true, startTime: '', endTime: '' }).requestedMinutes, null);
});

test('step validators and the complete event parser produce the same allowlisted fields', () => {
  assert.deepEqual({
    ...parseEventServices(base), ...parseEventWindow(base),
    ...parseEventLocation(base), ...parseEventAttendance(base),
  }, base);
  assert.deepEqual(parse({ artists: 99, policyVersion: 'bad', bookingMinutes: 5, options: [] }), base);
  for (const eventType of ['birthday-party', 'school-event', 'corporate-family-day', 'festival-community', 'other']) {
    assert.equal(parse({ eventType }).eventType, eventType);
  }
  for (const value of [null, [], 'event', 12]) assert.throws(() => parseEventV2(value));
  invalid({ eventType: 'unrecognized' });
  for (const value of [[], ['combo'], ['henna', 'henna'], 'henna', [42]]) invalid({ services: value });
});

test('versioned capacity policy preserves all service minutes and full participation', () => {
  assert.deepEqual(CAPACITY_POLICY, {
    version: 'capacity-v2.1', minimumBookingMinutes: 60, bookingIncrementMinutes: 30,
    additionalBufferMinutes: 0, participationPercent: 100,
    setupInsideServiceWindow: false, breakdownInsideServiceWindow: false,
    maxMinutes: 480, maxChildren: 200, minutesPerChild: { 1: 5, 2: 7, 3: 9 },
  });
});

test('each standalone service takes five minutes, with gems included in painting', () => {
  for (const service of [...services, 'face-gems']) {
    assert.equal(project({ services: [service] }).minutesPerChild, 5);
  }
  assert.equal(fullServiceCount(['face-gems', 'face-painting']), 1);
  assert.equal(fullServiceCount(['face-gems', 'henna']), 2);
  assert.equal(fullServiceCount(['not-sure']), 0);
  assert.equal(project({ services: ['face-gems', 'henna'] }).minutesPerChild, 7);
  assert.equal(project({ services: ['face-gems', ...services.slice(0, 3)] }).minutesPerChild, 9);
});

test('40 children over two hours need 2, 3 or 4 artists after whole-child rounding', () => {
  for (const [count, rate, perArtist, artists, extended] of [
    [1, 5, 24, 2, 210], [2, 7, 17, 3, 150], [3, 9, 13, 4, 150],
  ]) {
    const p = project({ services: services.slice(0, count) });
    assert.equal(p.policyVersion, 'capacity-v2.1');
    assert.equal(p.minutesPerChild, rate);
    assert.equal(p.childrenPerArtist, perArtist);
    assert.equal(p.reviewReason, null);
    assert.deepEqual(p.options[0], {
      id: 'recommended', artists, minutes: 120, capacity: perArtist * artists, endTime: '14:00',
    });
    assert.deepEqual(p.options[1], {
      id: 'limited', artists: 1, minutes: 120, capacity: perArtist, endTime: '14:00',
    });
    assert.equal(p.options[2].id, 'flexible');
    assert.equal(p.options[2].minutes, extended);
    assert.ok(p.options[2].artists < artists);
  }
});

test('10 paintings with gems fit one bookable hour without an unnecessary alternative', () => {
  const p = project({ services: ['face-painting', 'face-gems'], children: 10, endTime: '13:00' });
  assert.equal(p.requestedMinutes, 60);
  assert.equal(p.bookingMinutes, 60);
  assert.equal(p.minutesPerChild, 5);
  assert.equal(p.childrenPerArtist, 12);
  assert.deepEqual(p.options, [
    { id: 'recommended', artists: 1, minutes: 60, capacity: 12, endTime: '13:00' },
  ]);
});

test('rounded booking time never increases the unadjusted capacity', () => {
  const p = project({ endTime: '13:41', children: 23, countMode: 'approximate' });
  assert.equal(p.requestedMinutes, 101);
  assert.equal(p.bookingMinutes, 120);
  assert.equal(p.childrenPerArtist, 20);
  assert.equal(p.options[0].artists, 2);
  assert.equal(p.options[0].endTime, '13:41');
  assert.deepEqual(p.options[2], { id: 'flexible', minutes: 120, artists: 1, capacity: 24, endTime: '14:00' });
  assert.equal(project({ endTime: '13:41', children: 20 }).options.length, 1);
});

test('a window shorter than one child has no invented staffing count', () => {
  for (const [count, endTime] of [[1, '12:04'], [2, '12:06'], [3, '12:08']]) {
    const p = project({ endTime, services: services.slice(0, count) });
    assert.equal(p.reviewReason, 'short_window');
    assert.equal(p.childrenPerArtist, null);
    assert.deepEqual(p.options, [
      { id: 'manual', artists: null, minutes: null, capacity: null, endTime: null },
    ]);
  }
});

test('dedicated stations each serve the whole group, with no one-artist shortcut', () => {
  const event = parse({ staffingModel: 'dedicated_stations', services: [...services.slice(0, 2), 'face-gems'] });
  const p = projectEventV2(event);
  assert.equal(p.minutesPerChild, 5);
  assert.equal(p.childrenPerArtist, 24);
  assert.deepEqual(p.options, [
    { id: 'recommended', artists: 4, minutes: 120, capacity: 48, endTime: '14:00' },
    { id: 'flexible', artists: 2, minutes: 210, capacity: 42, endTime: '15:30' },
  ]);
  assert.throws(() => validateSelection(event, 'limited'));
  const three = project({ ...event, services: services.slice(0, 3), children: 24 });
  assert.deepEqual(three.options, [
    { id: 'recommended', artists: 3, minutes: 120, capacity: 24, endTime: '14:00' },
  ]);
});

test('unknowns, mixed choices, four services, large groups and long events require review', () => {
  for (const [changes, reason] of [
    [{ timeUnsure: true, startTime: '', endTime: '' }, 'time_unsure'],
    [{ timeUnsure: true, endTime: '' }, 'time_unsure'],
    [{ timeUnsure: true, endTime: '20:00' }, 'time_unsure'],
    [{ endTime: '20:01' }, 'over_eight_hours'],
    [{ startTime: '23:00', endTime: '23:59' }, 'next_day'],
    [{ children: null, countMode: 'unsure' }, 'unknown_count'],
    [{ children: 201 }, 'large_event'],
    [{ services: ['not-sure'] }, 'unknown_services'],
    [{ services: ['henna', 'not-sure'] }, 'unknown_services'],
    [{ services }, 'too_many_services'],
    [{ services, staffingModel: 'dedicated_stations' }, 'too_many_services'],
    [{ services: services.slice(0, 2), allServices: 'no' }, 'mixed_services'],
    [{ services: services.slice(0, 2), allServices: 'unsure' }, 'mixed_services'],
  ]) {
    const event = parse(changes);
    const p = projectEventV2(event);
    assert.equal(p.reviewReason, reason);
    assert.equal(p.minutesPerChild, null);
    assert.equal(p.childrenPerArtist, null);
    assert.deepEqual(p.options, [{ id: 'manual', artists: null, minutes: null, capacity: null, endTime: null }]);
    assert.equal(validateSelection(event, 'manual'), 'manual');
    assert.throws(() => validateSelection(event, 'recommended'));
  }
  assert.equal(parse({ countMode: 'unsure' }).children, null);
  assert.equal(project({ timeUnsure: true }).requestedMinutes, null);
  assert.equal(project({ endTime: '20:01' }).requestedMinutes, 481);
  assert.equal(project({ endTime: '20:01' }).bookingMinutes, null);
  assert.equal(project({ services: ['face-painting', 'face-gems'], allServices: 'unsure' }).reviewReason, null);
});

test('end times must be valid, ordered and on the event day', () => {
  for (const eventDate of ['', '2031-02-29', '2032-04-31', '2032-13-01', '2032-2-9', '0000-01-01']) {
    invalid({ eventDate });
  }
  for (const time of ['24:00', '12:60', '7:30', '', null, 700, '14:00Z']) {
    invalid({ startTime: time });
    invalid({ endTime: time });
  }
  invalid({ endTime: base.startTime });
  invalid({ startTime: '23:00', endTime: '01:00' });
  invalid({ timeUnsure: 'false' });
  const late = project({ startTime: '21:59', endTime: '23:59' });
  assert.deepEqual(late.options.map(option => option.id), ['recommended', 'limited']);
  const max = project({ endTime: '20:00', children: 200 });
  assert.equal(max.requestedMinutes, 480);
  assert.equal(max.reviewReason, null);
  assert.deepEqual(max.options.map(option => option.id), ['recommended', 'limited']);
});

test('a reported count is a positive integer, never a fallback or string coercion', () => {
  for (const countMode of ['exact', 'approximate']) {
    for (const children of [0, -1, 2.5, '40', null, undefined, NaN, Infinity, 2 ** 53]) {
      invalid({ countMode, children });
    }
  }
  invalid({ countMode: 'range' });
  invalid({ allServices: true });
  invalid({ staffingModel: 'other' });
});

test('both modes require a city and a five-digit ZIP string, without address leakage', () => {
  const full = { locationMode: 'full_address', street: '1 Example Way', state: 'CA' };
  assert.equal(parse({ ...full, venueName: '  Test Park ' }).venueName, 'Test Park');
  for (const mode of [{}, full]) {
    for (const zip of [null, 90012, '00000', '    ', ' 90012', '90012 ', '90012-1111', '1234', '12abc', '123456']) {
      invalid({ ...mode, zip });
    }
    for (const city of [' ', null, 'Town\nTown', '<script>', 'x'.repeat(101)]) invalid({ ...mode, city });
    assert.equal(parse({ ...mode, zip: '01234', venueName: undefined }).zip, '01234');
  }
  invalid({ ...full, state: '  ' });
  invalid({ ...full, street: '' });
  invalid({ locationMode: 'city_only' });
  assert.deepEqual(parse({ ...full, locationMode: 'zip_only' }), base);
});

test('travel review is separate from service capacity, and preserves Southern California', () => {
  for (const zip of ['90012', '92805', '93001', '93101', '93454', '91730', '92501', '92401', '92101', '93534']) {
    assert.equal(project({ zip }).travelReview, false, zip);
  }
  for (const zip of ['01234', '94102', '10001']) {
    const p = project({ zip });
    assert.equal(p.travelReview, true);
    assert.deepEqual(p.options, project().options);
  }
  assert.equal(project({ locationMode: 'full_address', street: '1 Example', state: 'NV' }).travelReview, true);
});

test('selections are recomputed from answers and reject stale or forged options', () => {
  const event = parse();
  for (const id of ['recommended', 'flexible', 'limited']) assert.equal(validateSelection(event, id), id);
  for (const value of ['manual', '', undefined, { id: 'recommended' }, ['limited'], 1, 'toString']) {
    assert.throws(() => validateSelection(event, value));
  }
  for (const previous of ['limited', 'flexible']) {
    assert.throws(() => validateSelection(parse({ children: 1 }), previous));
  }
});

test('staffing and proposed extensions are minimal across all 576,000 supported input combinations', () => {
  const time = minutes => [6 + Math.floor(minutes / 60), minutes % 60]
    .map(n => String(n).padStart(2, '0')).join(':');
  for (const staffingModel of ['multi_skill', 'dedicated_stations']) {
    for (const [count, rate] of [[1, 5], [2, 7], [3, 9]]) {
      const event = parse({ staffingModel, services: services.slice(0, count), startTime: '06:00' });
      const speed = staffingModel === 'multi_skill' ? rate : 5;
      const stations = staffingModel === 'multi_skill' ? 1 : count;
      for (let m = 1; m <= 480; m++) {
        const endTime = time(m);
        for (let children = 1; children <= 200; children++) {
          const p = projectEventV2({ ...event, endTime, children });
          assert.equal(p.requestedMinutes, m);
          assert.equal(p.bookingMinutes, Math.max(60, 30 * Math.ceil(m / 30)));
          if (m < speed) {
            assert.equal(p.reviewReason, 'short_window');
            continue;
          }
          const recommendation = p.options[0];
          assert.equal(recommendation.id, 'recommended');
          assert.equal(recommendation.minutes, m);
          assert.equal(recommendation.endTime, endTime);
          assert.equal(recommendation.capacity, Math.floor(m / speed) * recommendation.artists / stations);
          assert.ok(recommendation.capacity >= children);
          assert.ok(recommendation.capacity - Math.floor(m / speed) < children);
          const limited = staffingModel === 'multi_skill' && recommendation.artists > 1;
          assert.equal(p.options.some(o => o.id === 'limited'), limited);

          // Independently solve for the time needed with one fewer artist per
          // station. The production code searches available increments instead.
          const fewer = recommendation.artists / stations - 1;
          const required = fewer > 0 ? Math.ceil(children / fewer) * speed : Infinity;
          const earliest = m < 60 ? 60 : 30 * Math.ceil(required / 30);
          const flexible = p.options.find(o => o.id === 'flexible');
          if (earliest <= 480) {
            assert.equal(flexible.minutes, earliest);
            assert.equal(flexible.endTime, time(earliest));
            assert.ok(flexible.capacity >= children);
          } else {
            assert.equal(flexible, undefined);
          }
        }
      }
    }
  }
});
