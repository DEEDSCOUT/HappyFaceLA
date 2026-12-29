import type { CanonicalPlanMyPartyLead } from './canonical-lead.ts';

type Intake = NonNullable<CanonicalPlanMyPartyLead['intakeV2']>;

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

function overview(intake: Intake) {
  if (intake.inquiryType !== 'quote') return '';
  const {event, projection, coverageChoice} = intake;
  const describe = (id: string) => {
    const option = projection.options.find(o => o.id === id);
    if (!option?.artists) return id === 'recommended' ? 'Custom staffing review' : 'Not applicable';
    return option.artists + (option.artists === 1 ? ' artist' : ' artists') +
      ' × ' + option.minutes + ' min, until ' + option.endTime + ' PT, capacity ' + option.capacity;
  };
  const window = event.timeUnsure ? 'Timing to be confirmed' :
    event.startTime + ' to ' + event.endTime + ' PT (' + projection.requestedMinutes + ' min)';
  const labels: Record<string,string> = {recommended:'Serve everyone',limited:'One artist',flexible:'Flexible time',manual:'Custom staffing review'};
  return [
    intake.coverageChoices
      ? row('Quote each option separately', intake.coverageChoices.map(id => labels[id] + ' · ' + describe(id)).join(' | '))
      : row('Customer selection', coverageChoice ? labels[coverageChoice] : 'Preference not selected'),
    row('Requested window',event.eventDate + ' · ' + window),
    row('Recommended staffing', describe('recommended')),
    row('One artist with limited coverage',describe('limited')),
    row('Flexible time alternative',describe('flexible')),
    row('Location / ZIP',[event.venueName,event.street,event.city,event.state,event.zip].filter(Boolean).join(', ')),
  ].join('');
}

// Use only as an HTML body. No submitted value supplies a header or markup.
export function notificationV2(lead: CanonicalPlanMyPartyLead, intake: Intake) {
  const fields = capacityFields(intake);
  const general = intake.inquiryType === 'general';
  const title = general ? 'General question' : 'Custom quote request';
  const html = [
    '<h2>' + title + '</h2><table>',
    overview(intake),
    row('Reference', lead.leadId), row('Source', lead.sourcePage),
    row('Name', lead.firstName + ' ' + lead.lastName), row('Email', lead.email),
    row('Phone', lead.phone), row('Contact preference', lead.preferredContactMethod),
    ...general ? [] : [
      row('Event', lead.eventType), row('Date', lead.eventDate),
      row('Start', lead.startTime), row('Requested end', fields.requested_end_time),
      row('Time uncertain', fields.time_unsure ? 'Yes' : 'No'),
      row('Venue', fields.venue_name), row('Street', fields.event_street),
      row('City', lead.eventCity), row('State', fields.event_state), row('ZIP', fields.event_zip),
      row('Travel review', fields.travel_review ? 'Yes' : 'No'),
      row('Services', lead.services.join(', ')), row('Package interest', lead.selectedPackage),
      row('Gallery choices', intake.gallerySlugs.join(', ')),
      row('Children', fields.participating_children ?? 'Unknown'), row('Count type', fields.count_mode),
      row('All services for each child', fields.all_services), row('Staffing', fields.staffing_model),
      row('Requested minutes', fields.requested_minutes), row('Booking minutes', fields.booking_minutes),
      row('Recommended artists', fields.recommended_artists), row('Coverage preference', fields.coverage_choice),
      row('Selected artists', lead.requiredArtistCount), row('Selected minutes', lead.serviceWindowMinutes),
      row('Selected end', fields.selected_end_time), row('Selected capacity', fields.selected_capacity),
      row('Review reason', fields.capacity_review_reason),
    ],
    row(general ? 'Question' : 'Notes', lead.notes), '</table>',
  ].join('');
  return {
    ...fields, owner_summary_html: html,
    gallery_slugs: intake.gallerySlugs, selected_package: lead.selectedPackage || null,
  };
}
