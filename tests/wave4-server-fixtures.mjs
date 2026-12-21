// Adapter for the existing Slice 1 fixtures only. A synthetic grant is explicit
// here so the old preservation assertions exercise the consented route.
export const syntheticGrant = {
  ad_storage: 'granted',
  ad_user_data: 'granted',
  analytics_storage: 'granted',
  ad_personalization: 'denied',
};

export function consentedFixture(payload, preferSubmit = false) {
  const first = {};
  const latest = {};
  for (const field of ['gclid', 'gbraid', 'wbraid', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content']) {
    first[field] = payload['first_' + field];
    const submit = 'submit_' + field;
    latest[field] = (preferSubmit || field.startsWith('utm_')) && Object.hasOwn(payload, submit)
      ? payload[submit] : payload[field];
  }
  const at = Date.now() - 500;
  return {
    ...payload,
    wave4: { consent: syntheticGrant, first: { at, params: first }, latest: { at, params: latest } },
  };
}
