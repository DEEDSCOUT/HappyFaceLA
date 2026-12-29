import type { CanonicalPlanMyPartyLead } from './canonical-lead.ts';
import type { CoverageOption } from '../booking/coverage-options.ts';
import { fullServiceCount } from '../booking/capacity-policy.ts';

type Intake = NonNullable<CanonicalPlanMyPartyLead['intakeV2']>;
type Quote = Extract<Intake, { inquiryType: 'quote' }>;

// Additive receiver mapping. Columns A–AP and the stable key in B stay in
// their current order. Render null as a blank cell and preserve ZIP as text.
export const CAPACITY_COLUMNS = [
  'intake_version', 'inquiry_type', 'location_mode', 'event_street', 'event_state', 'event_zip',
  'venue_name', 'requested_end_time', 'time_unsure', 'count_mode', 'participating_children',
  'all_services', 'staffing_model', 'capacity_policy_version', 'requested_minutes', 'booking_minutes',
  'minutes_per_child', 'children_per_artist', 'coverage_choice', 'selected_capacity', 'travel_review',
  'capacity_review_reason', 'recommended_artists', 'selected_end_time',
] as const;

function capacityFields(intake: Intake) {
  const quote = intake.inquiryType === 'quote' ? intake : null;
  const event = quote?.event;
  const plan = quote?.projection;
  const choice = plan?.options.find(option => option.id === quote?.coverageChoice);
  return {
    intake_version: intake.version,
    inquiry_type: intake.inquiryType,
    location_mode: event?.locationMode ?? null,
    event_street: event?.street || null,
    event_state: event?.state || null,
    event_zip: event?.zip ?? null,
    venue_name: event?.venueName || null,
    requested_end_time: event?.endTime || null,
    time_unsure: event?.timeUnsure ?? null,
    count_mode: event?.countMode ?? null,
    participating_children: event?.children ?? null,
    all_services: event?.allServices ?? null,
    staffing_model: event?.staffingModel ?? null,
    capacity_policy_version: plan?.policyVersion ?? null,
    requested_minutes: plan?.requestedMinutes ?? null,
    booking_minutes: choice?.id === 'flexible' ? choice.minutes : plan?.bookingMinutes ?? null,
    minutes_per_child: plan?.minutesPerChild ?? null,
    children_per_artist: plan?.childrenPerArtist ?? null,
    coverage_choice: quote?.coverageChoices?.join(', ') ?? quote?.coverageChoice ?? null,
    selected_capacity: choice?.capacity ?? null,
    travel_review: plan?.travelReview ?? null,
    capacity_review_reason: plan?.reviewReason ?? (quote?.coverageChoices ? 'quote_alternatives' :
      quote && !choice ? 'coverage_not_selected' : null),
    recommended_artists: plan?.options.find(option => option.id === 'recommended')?.artists ?? null,
    selected_end_time: choice?.endTime ?? null,
  };
}

const entities: Record<string, string> = {
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
};

function row(label: string, value: unknown) {
  if (value == null || value === '') return '';
  const escaped = String(value).replace(/[&<>"']/g, char => entities[char]);
  return '<tr><th scope="row">' + label + '</th><td>' + escaped + '</td></tr>';
}

const reviewReasons: Record<string, string> = {
  time_unsure: 'Confirm the service times.',
  unknown_count: 'Confirm the number of participating children.',
  large_event: 'Plan staffing for a large group.',
  unknown_services: 'Confirm the requested services.',
  too_many_services: 'Plan staffing for four or more services.',
  mixed_services: 'Confirm which activities each child will try.',
  short_window: 'Check whether the requested service window is long enough.',
  over_eight_hours: 'Review the service window over eight hours.',
  next_day: 'Check the booking length across midnight.',
};

function optionDetail(option: CoverageOption, plan: Quote['projection']) {
  if (option.id === 'manual') return 'Custom staffing review';
  const label = { recommended: 'Serve everyone', limited: 'Limited coverage', flexible: 'Flexible end' }[option.id];
  const booking = plan.bookingMinutes && option.minutes && plan.bookingMinutes > option.minutes
    ? ' · book ' + plan.bookingMinutes + ' min per artist' : '';
  return label + ' · ' + option.artists + (option.artists === 1 ? ' artist' : ' artists') +
    ' × ' + option.minutes + ' min · ends ' + option.endTime + ' PT · capacity ' + option.capacity + booking;
}

function coverageRows(quote: Quote) {
  const { projection, coverageChoice, coverageChoices } = quote;
  const ids = coverageChoices ?? (coverageChoice ? [coverageChoice] : []);
  // Only use the options the server offered. A request window shared by
  // multiple choices is never their selected duration or their booking length.
  const selected = projection.options.filter(option => ids.includes(option.id));
  const alternatives = projection.options.filter(option => !ids.includes(option.id));
  const review = projection.reviewReason;
  const separate = selected.length > 1;
  return [
    separate ? row('Quote each option separately', selected.length + ' options requested') : '',
    !selected.length ? row('Quote preference', 'No option selected. Confirm coverage.') : '',
    ...selected.map((option, index) => row(separate ? 'Selected option ' + (index + 1) : 'Option to quote',
      optionDetail(option, projection))),
    review ? row('Manual review', reviewReasons[review] ?? 'Confirm staffing and timing.') : '',
    ...alternatives.map(option => row('Unselected alternative', optionDetail(option, projection))),
  ].join('');
}

function planningRows({ event, projection }: Quote) {
  const multiple = fullServiceCount(event.services) > 1;
  const stations = multiple && event.staffingModel === 'dedicated_stations';
  const mix = { yes: 'All services per child', no: 'Children choose different activities', unsure: 'Service mix to confirm' };
  const staffing = stations ? 'Separate stations' : 'Same artist for all services';
  const pace = projection.minutesPerChild;
  return [
    multiple ? row('Service mix', mix[event.allServices]) : '',
    multiple && event.allServices === 'yes' ? row('Staffing model', staffing) : '',
    pace ? row('Estimated pace', pace + ' min per child' + (stations ? ' per station' : '')) : '',
  ].join('');
}

function quoteRows(lead: CanonicalPlanMyPartyLead, quote: Quote) {
  const { event, projection } = quote;
  const window = event.timeUnsure ? 'Timing to be confirmed' :
    event.startTime + ' to ' + event.endTime + ' PT (' + projection.requestedMinutes + ' min)';
  const children = event.children === null ? 'Unknown' :
    (event.countMode === 'approximate' ? 'About ' : '') + event.children;
  const assumptions = planningRows(quote);
  return [
    row('Customer request', event.eventType.replaceAll('-', ' ') + ' · ' + event.eventDate),
    row('Requested window', window),
    event.timeUnsure && event.startTime ? row('Tentative start', event.startTime + ' PT') : '',
    event.timeUnsure && event.endTime ? row('Tentative end', event.endTime + ' PT') : '',
    row('Participating children', children),
    row('Services', event.services.map(id => id === 'not-sure' ? 'Help me choose' : id.replaceAll('-', ' ')).join(', ')),
    row('Package interest', lead.selectedPackage),
    row('Gallery choices', quote.gallerySlugs.join(', ')),
    row('Event location', [event.venueName, event.street, event.city, event.state, event.zip].filter(Boolean).join(', ')),
    row('Notes', lead.notes),
    coverageRows(quote),
    row('Travel fee', lead.travelNote),
    projection.travelReview ? row('Regional review', 'Check the service area and availability.') : '',
    assumptions ? row('Planner assumptions', 'Estimates only. Confirm staffing and availability.') + assumptions : '',
  ].join('');
}

// Use only as an HTML body. No submitted value supplies a header or markup.
export function notificationV2(lead: CanonicalPlanMyPartyLead, intake: Intake) {
  const fields = capacityFields(intake);
  const general = intake.inquiryType === 'general';
  const title = general ? 'General question' : 'Custom quote request';
  const html = [
    '<h2>' + title + '</h2><table>',
    intake.inquiryType === 'quote' ? quoteRows(lead, intake) : row('Question', lead.notes),
    row('Reference', lead.leadId), row('Source', lead.sourcePage),
    row('Name', lead.firstName + ' ' + lead.lastName), row('Email', lead.email),
    row('Phone', lead.phone), row('Contact preference', lead.preferredContactMethod),
    '</table>',
  ].join('');
  return {
    ...fields, owner_summary_html: html,
    gallery_slugs: intake.gallerySlugs, selected_package: lead.selectedPackage || null,
  };
}
