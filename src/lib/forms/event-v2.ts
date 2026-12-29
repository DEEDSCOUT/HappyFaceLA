import { isRecord } from '../booking/availability-validation.ts';
import { CAPACITY_POLICY, SERVICE_CHOICES } from '../booking/capacity-policy.ts';
import { staffingPlan, type Participation } from '../booking/capacity-v2.ts';
import { coverageOptions, type CoverageOption } from '../booking/coverage-options.ts';
import { parseEventLocation, needsTravelReview, type EventLocation } from './event-location.ts';
import { eventDuration, parseEventWindow, type EventWindow } from './event-window.ts';

export { fullServiceCount } from '../booking/capacity-policy.ts';
export { parseEventLocation, parseEventWindow };

interface EventServices {
  eventType: string;
  services: string[];
}

export interface EventV2 extends EventServices, EventWindow, EventLocation, Participation {}

export interface Projection {
  policyVersion: typeof CAPACITY_POLICY.version | 'capacity-v2.0';
  requestedMinutes: number | null;
  bookingMinutes: number | null;
  minutesPerChild: number | null;
  childrenPerArtist: number | null;
  reviewReason: string | null;
  travelReview: boolean;
  options: CoverageOption[];
}

const EVENT_TYPES = [
  'birthday-party', 'school-event', 'corporate-family-day', 'festival-community', 'other',
];

export function parseEventServices(raw: unknown): EventServices {
  if (!isRecord(raw) || typeof raw.eventType !== 'string' || !EVENT_TYPES.includes(raw.eventType)) {
    throw new Error('Please choose an event type.');
  }
  const { eventType, services } = raw;
  if (!Array.isArray(services) || !services.length || services.length > SERVICE_CHOICES.length ||
      [...services].some(service => !SERVICE_CHOICES.includes(service)) ||
      new Set(services).size !== services.length) {
    throw new Error('Please select a service or choose not sure.');
  }
  return { eventType, services: [...services] };
}

export function parseEventAttendance(raw: unknown): Participation {
  if (!isRecord(raw)) throw new Error('Please enter participation details.');
  const { countMode, children, allServices, staffingModel } = raw;
  if (countMode !== 'exact' && countMode !== 'approximate' && countMode !== 'unsure') {
    throw new Error('Choose an exact count, an estimate or not sure.');
  }
  if (allServices !== 'yes' && allServices !== 'no' && allServices !== 'unsure') {
    throw new Error('Will every child receive all selected services?');
  }
  if (staffingModel !== 'multi_skill' && staffingModel !== 'dedicated_stations') {
    throw new Error('Choose how you would like the artists to work.');
  }
  if (countMode === 'unsure') return { countMode, children: null, allServices, staffingModel };
  if (typeof children !== 'number' || !Number.isSafeInteger(children) || children < 1) {
    throw new Error('Enter a whole number of children, or choose not sure.');
  }
  return { countMode, children, allServices, staffingModel };
}

// Build a fresh object at both trust boundaries. Client-calculated fields are
// never authoritative, including when a visitor restores a saved plan.
export function parseEventV2(raw: unknown): EventV2 {
  return {
    ...parseEventServices(raw),
    ...parseEventWindow(raw),
    ...parseEventLocation(raw),
    ...parseEventAttendance(raw),
  };
}

export function projectEventV2(event: EventV2, policyVersion: Projection['policyVersion'] = CAPACITY_POLICY.version): Projection {
  const minimum = policyVersion === 'capacity-v2.0' ? 90 : CAPACITY_POLICY.minimumBookingMinutes;
  const duration = eventDuration(event, minimum);
  const plan = staffingPlan(event);
  const base = {
    policyVersion,
    requestedMinutes: duration.requestedMinutes,
    bookingMinutes: duration.bookingMinutes,
    travelReview: needsTravelReview(event),
  };
  if (duration.requestedMinutes !== null && duration.bookingMinutes !== null && typeof plan !== 'string') {
    const coverage = coverageOptions(plan, event.startTime, event.endTime, duration.requestedMinutes, duration.bookingMinutes, minimum);
    if (coverage) return { ...base, reviewReason: null, minutesPerChild: plan.minutesPerChild, ...coverage };
  }
  return {
    ...base,
    reviewReason: duration.reviewReason ?? (typeof plan === 'string' ? plan : 'short_window'),
    minutesPerChild: null,
    childrenPerArtist: null,
    options: [{ id: 'manual', artists: null, minutes: null, capacity: null, endTime: null }],
  };
}

export function validateSelection(event: EventV2, selection: unknown): string {
  const option = projectEventV2(event).options.find(({ id }) => id === selection);
  if (!option) throw new Error('Please select one of the available coverage options.');
  return option.id;
}

// Keep the menu and server on the same set of plans. A short request that
// fits one artist must not secretly accept an extension hidden by the planner.
export function offeredCoverage(event: EventV2, planner: boolean): Projection {
  const p = projectEventV2(event);
  const fits = planner && event.children !== null && p.childrenPerArtist !== null &&
    event.children <= p.childrenPerArtist && p.options.some(op => op.id === 'recommended' && op.artists === 1);
  return fits ? { ...p, options: p.options.filter(op => op.id === 'recommended') } : p;
}

// Deterministic menu order keeps a retry identical after toggling a choice.
// Never accept a partly valid set by silently dropping the other choices.
export function quoteChoices(plan: Projection, raw: unknown): string[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > plan.options.length) {
    throw new Error('Please select one or more options for your quote.');
  }
  const choices = plan.options.filter(option => raw.includes(option.id)).map(option => option.id);
  if (choices.length !== raw.length) throw new Error('Please review your quote options.');
  return choices;
}
