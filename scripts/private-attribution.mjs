// Operator-side library only. No Pages route, CLI output, files or bulk mode.
// A trusted measurement process supplies its current per-lead consent resolver
// and an operator-scoped D1 credential. Never accept either from a browser.
import { adsAllowed, sanitizeSubmissionAttribution } from '../src/lib/outcome-measurement/submission-attribution.ts';
import { filterSubmissionMarketing } from '../src/lib/outcome-measurement/marketing-fields.ts';

const lead = /^(?:lead_[a-f0-9]{28}|[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const receipt = `SELECT i.route, i.received_at,
  json_extract(i.canonical_payload_json,'$.wave4') AS attribution
  FROM website_intake i JOIN web_conversion_eligible_receipts_v1 e ON e.lead_id=i.website_lead_id
  WHERE i.website_lead_id=? AND json_extract(i.canonical_payload_json,'$.leadId')=i.website_lead_id
  AND coalesce(json_extract(i.canonical_payload_json,'$.intakeV2.inquiryType'),'quote')='quote'
  LIMIT 2`;
const capture = `SELECT a.gclid, a.gbraid, a.wbraid
  FROM lead_attribution_v1 a JOIN lead_attribution_insert_audit_v1 l
  USING(source_system,source_lead_id,record_sha256,capture_state)
  WHERE source_lead_id=? AND source_system=? AND capture_state='CAPTURED' LIMIT 2`;

async function select(account, database, token, sql, params) {
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${database}/query`, {
    method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(8000),
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ sql, params }),
  });
  if (response.status !== 200 || response.redirected) return null;
  const { success, result } = await response.json();
  if (success !== true || !Array.isArray(result) || result.length !== 1) return null;
  const [query] = result;
  if (query.success !== true || query.meta?.rows_written !== 0 ||
      !Array.isArray(query.results) || query.results.length !== 1) return null;
  return query.results[0];
}

const clicks = ['gclid','gbraid','wbraid'];
function project(touch) {
  if (!touch) return null;
  const { params } = touch;
  if (params.wbraid && (params.gclid || params.gbraid)) throw Error('Ambiguous attribution');
  const fields = {};
  for (const key of clicks) {
    if (/^(?:present|redacted|unknown|google_marker|null|none|yes|no|true|false|0|1)$/i.test(params[key])) {
      throw Error('Invalid marker');
    }
    fields[key] = params[key] ?? null;
  }
  for (const [key,value] of Object.entries(params)) if (key.startsWith('utm_')) fields[key] = value;
  return fields;
}

// Missing, unauthenticated, expired, denied, incomplete and quarantined data
// all return null. A receipt's historical grants alone never authorize reuse.
export async function lookupAttribution(websiteLeadId, currentAuthorization) {
  try {
    const { HFLA_MEASUREMENT_READ_TOKEN: token, HFLA_CF_ACCOUNT_ID: account,
      HFLA_AVAILABILITY_D1_ID: intake, HFLA_OUTCOME_D1_ID: outcome } = process.env;
    if (typeof websiteLeadId !== 'string' || !lead.test(websiteLeadId) || !token?.trim() ||
        !/^[a-f0-9]{32}$/.test(account) || !uuid.test(intake) || !uuid.test(outcome) || intake === outcome) return null;
    const authorized = async () => {
      const auth = await currentAuthorization(websiteLeadId);
      return auth?.website_lead_id === websiteLeadId && auth.purpose === 'measurement' &&
        auth.globalPrivacyControl === false && Number.isSafeInteger(auth.expiresAt) && auth.expiresAt > Date.now() &&
        auth.consent?.analytics_storage === 'granted' && adsAllowed(auth.consent);
    };
    if (!await authorized()) return null;
    const row = await select(account, intake, token, receipt, [websiteLeadId]);
    if (!row || !['/api/lead','/api/quote-request'].includes(row.route)) return null;
    const submitted = Date.parse(row.received_at);
    if (!Number.isFinite(submitted) || submitted > Date.now()) return null;
    const wave4 = JSON.parse(row.attribution);
    if (filterSubmissionMarketing({wave4}).discarded) return null;
    const pair = sanitizeSubmissionAttribution(wave4, submitted);
    if (!adsAllowed(pair.consent) || pair.consent.analytics_storage !== 'granted') return null;
    for (const key of ['first','latest']) {
      if (wave4[key] && Object.keys(wave4[key].params).length !== Object.keys(pair[key]?.params ?? {}).length) return null;
    }
    const first = project(pair.first), latest = project(pair.latest);
    if (!first && !latest) return null;
    const system = row.route === '/api/lead' ? 'HFLA_WEB_LEAD' : 'HFLA_PLAN_MY_PARTY';
    const audit = await select(account, outcome, token, capture, [websiteLeadId, system]);
    if (!audit || clicks.some(key => audit[key] !== (latest?.[key] ?? null)) || !await authorized()) return null;
    return { website_lead_id: websiteLeadId, first_touch: first, latest_touch: latest };
  } catch { return null; }
}
