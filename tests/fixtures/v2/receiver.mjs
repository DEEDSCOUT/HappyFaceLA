// Offline receiver contract. No provider connections, customer data or destinations.
// A–AP are positional. The existing duplicate lookup compares B with lead_id.
export const legacyColumns = [
  'created_at', 'lead_id', 'first_name', 'last_name', 'phone', 'email', 'event_date', 'start_time',
  'event_city', 'event_type', 'preferred_contact_method', 'child_count_bucket', 'services_requested',
  'customer_budget_label', 'message', 'source_page', 'utm_source', 'utm_medium', 'utm_campaign',
  'utm_term', 'utm_content', 'gclid', 'fbclid', 'msclkid', 'proof_token_or_notes', 'duration_minutes',
  'computed_end_time', 'child_count_actual_label', 'child_count_confidence', 'design_style',
  'travel_source', 'travel_zone', 'travel_note', 'system_estimated_total_cents', 'system_retainer_cents',
  'pricing_source', 'manual_review_reasons', 'canonical_summary', 'quote_classification',
  'pricing_confidence', 'travel_fee_estimate_cents', 'event_venue_or_address',
];

const aliases = {
  start_time: 'preferred_start_time', preferred_contact_method: 'preferred_contact_method_label',
  child_count_bucket: 'child_range', customer_budget_label: 'budget_display_label', message: 'notes',
  proof_token_or_notes: 'notes', computed_end_time: 'estimated_service_end_time',
  child_count_actual_label: 'exact_child_count', child_count_confidence: 'child_count_confidence_label',
};

export const positions = {
  AQ: 'intake_version', AR: 'inquiry_type', AS: 'location_mode', AT: 'event_street',
  AU: 'event_state', AV: 'event_zip', AW: 'venue_name', AX: 'requested_end_time',
  AY: 'time_unsure', AZ: 'count_mode', BA: 'participating_children', BB: 'all_services',
  BC: 'staffing_model', BD: 'capacity_policy_version', BE: 'requested_minutes',
  BF: 'booking_minutes', BG: 'minutes_per_child', BH: 'children_per_artist',
  BI: 'coverage_choice', BJ: 'selected_capacity', BK: 'travel_review',
  BL: 'capacity_review_reason', BM: 'recommended_artists', BN: 'selected_end_time',
};

const fields = Object.values(positions);
const cell = value => value === null || ['string', 'boolean'].includes(typeof value) || Number.isFinite(value);
const countFields = ['participating_children', 'requested_minutes', 'booking_minutes', 'minutes_per_child',
  'children_per_artist', 'selected_capacity', 'recommended_artists'];

function versionOf(message) {
  if (!message || typeof message.lead_id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(message.lead_id) ||
      message.website_lead_id !== message.lead_id) throw new Error('Receipt key mismatch');
  // V1 has no marker. A partial V2 envelope must never silently take this branch.
  if (!Object.hasOwn(message, 'intake_version')) {
    if (fields.some(key => Object.hasOwn(message, key)) || Object.hasOwn(message, 'owner_summary_html')) {
      throw new Error('Missing intake version');
    }
    return 1;
  }
  if (message.intake_version !== '2' || !['quote', 'general'].includes(message.inquiry_type) ||
      fields.some(key => !Object.hasOwn(message, key) || !cell(message[key]))) {
    throw new Error('Invalid receiver mapping');
  }
  if (message.inquiry_type === 'general') {
    if (fields.slice(2).some(key => message[key] !== null)) throw new Error('Unexpected question details');
  } else if (typeof message.event_zip !== 'string' || !/^\d{5}$/.test(message.event_zip) ||
      typeof message.time_unsure !== 'boolean' || typeof message.travel_review !== 'boolean' ||
      countFields.some(key => message[key] !== null && !Number.isSafeInteger(message[key]))) {
    throw new Error('Invalid quote details');
  }
  return 2;
}

export function legacyRow(message) {
  versionOf(message);
  const joined = key => {
    const list = message[key];
    if (!Array.isArray(list) || [...list].some(item => typeof item !== 'string')) throw new Error('Invalid list');
    return list.join(', ');
  };
  const services = joined('services_requested');
  return legacyColumns.map(header => {
    if (header === 'services_requested') return services;
    if (header === 'manual_review_reasons') return joined(header);
    if (header === 'canonical_summary') {
      return 'Lead ' + [message.lead_id, message.event_type,
        (message.event_date ?? '') + ' ' + (message.preferred_start_time ?? ''), message.event_city,
        services, message.child_range, message.design_style, message.budget_display_label].join(' | ');
    }
    const key = aliases[header] ?? header;
    if (!Object.hasOwn(message, key) || !cell(message[key])) throw new Error('Incomplete legacy mapping');
    return message[key] ?? '';
  });
}

export function rawAppend(prior, notification) {
  const version = versionOf(notification);
  if (!Array.isArray(prior) || prior.length !== 42 || [...prior].some(value => !cell(value)) ||
      notification.lead_id !== prior[1]) {
    throw new Error('Legacy row mismatch');
  }
  const additional = fields.map(key => version === 1 ? '' : notification[key] ?? '');
  return { valueInputOption: 'RAW', values: [[...prior, ...additional]] };
}

const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = value => String(value).replace(/[&<>"']/g, char => entities[char]);

function legacySummary(message) {
  const values = legacyRow(message);
  // Only the fixed field labels supply markup. Keep the reference and inquiry first.
  const order = ['lead_id', 'message', 'created_at', 'first_name', 'last_name', 'phone', 'email',
    ...legacyColumns.filter(header => !['lead_id', 'message', 'created_at', 'first_name', 'last_name',
      'phone', 'email', 'proof_token_or_notes', 'canonical_summary'].includes(header))];
  return '<h2>Website inquiry</h2><table>' + order.map(header => {
    const value = values[legacyColumns.indexOf(header)];
    if (value === '') return '';
    return '<tr><th scope="row">' + header.replaceAll('_', ' ') + '</th><td>' + escape(value) + '</td></tr>';
  }).join('') + '</table>';
}

function v2Summary(message) {
  const title = message.inquiry_type === 'quote' ? 'Custom quote request' : 'General question';
  const html = message.owner_summary_html;
  // Only the sender's fixed table structure is accepted as a raw HTML body.
  const prefix = '<h2>' + title + '</h2><table>';
  if (typeof html !== 'string' || !html.startsWith(prefix) || !html.endsWith('</table>') ||
      !/^(?:<tr><th scope="row">[^<>]+<\/th><td>[^<>]+<\/td><\/tr>)+$/.test(html.slice(prefix.length, -8)) ||
      !html.includes('<th scope="row">Reference</th><td>' + message.lead_id + '</td>')) {
    throw new Error('Invalid owner summary');
  }
  return html;
}

export function gmailDraft(notification, fallback) {
  const version = versionOf(notification);
  if (typeof fallback !== 'string' || !fallback.trim() || /[\r\n]/.test(fallback)) throw new Error('Invalid fallback');
  const email = notification.email;
  const valid = typeof email === 'string' && email.length <= 254 &&
    /^[a-z0-9._%+~-]+@[a-z0-9.-]+\.[a-z]{2,63}$/i.test(email);
  return { replyTo: valid ? email : fallback, html: version === 1 ? legacySummary(notification) : v2Summary(notification) };
}
