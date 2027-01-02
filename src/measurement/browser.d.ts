type HflaConsent = import('../lib/outcome-measurement/submission-attribution').MeasurementConsent;
type HflaAttribution = import('../lib/outcome-measurement/submission-attribution').SubmissionAttribution;
type HflaAction =
  | 'hfla_quote_start' | 'quote_form_start' | 'hire_face_painter_form_start' | 'packages_form_start'
  | 'phone_click' | 'sms_click' | 'instagram_click' | 'package_click'
  | 'hfla_gallery_to_wizard' | 'hfla_gallery_view' | 'hfla_gallery_filter'
  | 'hfla_gallery_inspiration_select' | 'hfla_gallery_image_open' | 'pricing_view' | 'testimonial_form_submit';
type HflaConversion = 'hfla_quote_submit' | 'generate_lead' | 'hire_face_painter_form_submit';
// Ephemeral digest fields are never part of a general-purpose signal or snapshot.
type HflaAdsMatch = Readonly<{
  sha256_email_address?: string;
  sha256_phone_number?: string;
}>;
type HflaDiagnostic = 'hfla_planner_step' | 'hfla_planner_error' | 'hfla_planner_exit' | 'hfla_planner_accepted';
type HflaPlannerError = 'validation' | 'consent' | 'past_date' | 'turnstile' | 'edge_challenge' | 'rate_limit' |
  'network' | 'timeout' | 'server' | 'invalid_receipt' | 'eligibility';
type HflaErrorField = 'event' | 'service' | 'date' | 'start' | 'end' | 'address' | 'city' | 'region' | 'postal' |
  'venue' | 'count' | 'participation' | 'staffing' | 'coverage' | 'given' | 'family' | 'mail' | 'method' |
  'mobile' | 'notes' | 'permission' | 'security' | 'request' | 'other';
type HflaVerification = 'idle' | 'loading' | 'ready' | 'expired' | 'timed_out' | 'failed' | 'unsupported' | 'unavailable' | 'rejected';
type HflaStep = Readonly<{
  planner_step: number;
  error_reason?: HflaPlannerError;
  error_field?: HflaErrorField;
  verification_state?: HflaVerification;
  step?: number;
  planner_steps: 4 | 5 | 8;
  viewport_group: 'mobile' | 'desktop';
}>;

type HflaSignal = Readonly<
  | { name: 'page_view' | HflaAction }
  | ({ name: HflaDiagnostic; click_evidence: 'google_marker' | 'unknown' } & HflaStep)
  | { name: HflaConversion; lead_id: string; event_id: string; transaction_id: string; click_evidence?: 'google_marker' | 'unknown' }
>;
type HflaPolicy = Readonly<{
  defaults: Readonly<HflaConsent>;
  consent: Readonly<HflaConsent>;
  expiresAt: number;
  period?: number;
  redactAdsData: true;
  urlPassthrough: false;
  automaticPageViews: false;
  signals: false;
  personalization: boolean;
  enhancedConversions: boolean;
}>;

// Implemented only by an independently approved host. See docs/measurement-transport.md.
interface HflaMeasurementTransport {
  readonly version: 1;
  readonly configure: (policy: HflaPolicy) => boolean;
  readonly send: (signal: HflaSignal, match?: HflaAdsMatch) => boolean;
  readonly stop: () => void;
}

interface Window {
  readonly hflaMeasurementTransport?: HflaMeasurementTransport;
  hflaMeasure?: Readonly<{
    event: (name: string) => boolean;
    finish: (route: string, result: unknown, name: string, snapshot?: unknown, match?: Promise<HflaAdsMatch | undefined>) => Promise<boolean>;
    canMatch: (snapshot: unknown, result: unknown) => boolean;
    currentSubmission: (snapshot: unknown) => boolean;
    protectedSubmission: (snapshot: unknown) => boolean;
    snapshot: (purpose?: 'interaction') => HflaAttribution;
    diagnostics: () => Readonly<Record<'acceptance' | 'eligibility' | 'permit' | 'claim' | 'dispatch', number> &
      { missing_protected_evidence?: number }>;
    landingPaths: () => { landing_page?: string; first_landing_page?: string; submit_landing_page?: string };
    plannerDiagnostics: () => readonly HflaStep[];
    planner: (name: HflaDiagnostic, detail: HflaStep) => boolean;
  }>;
}
