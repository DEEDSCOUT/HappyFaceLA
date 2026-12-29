// A stale tab must never fall through to another adapter. This response is
// emitted before persistence, dispatch or issuing any conversion permit.
export const FORM_STATE_HEADER = 'X-HFLA-Form-State';
export const VERSION_CHANGED = 'version-changed';

// These fields have never been part of a V1 submission. Test before the
// URL-encoded adapter can strip unknown keys or the V1 parser can ignore them.
export const V2_ONLY = [
  'cf-turnstile-response', 'locationMode', 'countMode', 'coverageChoice', 'coverageChoices', 'quotePolicy',
  'staffingModel', 'allServices', 'timeUnsure',
] as const;

export function formChanged(): Response {
  return Response.json({
    ok: false, received: false, persisted: false, conversion_eligible: false,
    ownerNotificationQueued: false, ownerNotificationSent: false, sheetWritten: false, crmPosted: false,
    error: 'form_version_changed',
    message: 'This form has changed. Open the current form to review and send your request.',
  }, {
    status: 400,
    headers: { 'Cache-Control': 'no-store', [FORM_STATE_HEADER]: VERSION_CHANGED },
  });
}

export function isFormChange(response: Response): boolean {
  return response.status === 400 && !response.redirected &&
    response.headers.get(FORM_STATE_HEADER) === VERSION_CHANGED;
}
