// Local receiver contract only. Consume the existing 42-column A–AP row
// unchanged. The append key is in B. No provider connection or real records.
export const positions = {
  AQ: 'intake_version', AR: 'inquiry_type', AS: 'location_mode', AT: 'event_street',
  AU: 'event_state', AV: 'event_zip', AW: 'venue_name', AX: 'requested_end_time',
  AY: 'time_unsure', AZ: 'count_mode', BA: 'participating_children', BB: 'all_services',
  BC: 'staffing_model', BD: 'capacity_policy_version', BE: 'requested_minutes',
  BF: 'booking_minutes', BG: 'minutes_per_child', BH: 'children_per_artist',
  BI: 'coverage_choice', BJ: 'selected_capacity', BK: 'travel_review',
  BL: 'capacity_review_reason', BM: 'recommended_artists', BN: 'selected_end_time',
};

export function rawAppend(prior, notification) {
  if (prior.length !== 42 || !notification.website_lead_id || notification.website_lead_id !== prior[1]) {
    throw new Error('Legacy row mismatch');
  }
  const additional = Object.values(positions).map(key => {
    if (!Object.hasOwn(notification, key)) throw new Error('Incomplete receiver mapping');
    return notification[key] ?? '';
  });
  return { valueInputOption: 'RAW', values: [[...prior, ...additional]] };
}

export function gmailDraft(notification, fallback) {
  const email = notification.email;
  const valid = typeof email === 'string' && email.length <= 254 &&
    /^[a-z0-9_+.'-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(email);
  return { replyTo: valid ? email : fallback, html: notification.owner_summary_html };
}
