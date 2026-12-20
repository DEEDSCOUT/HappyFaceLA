// Separate scheduled Worker, never a public Pages route. No credentials,
// infrastructure or schedule are installed by the local rehearsal.
type Reader = {prepare(q: string): {bind(...args: string[]): {first(): Promise<Record<string, number> | null>}}};
type Alert = { fetch(request: Request): Promise<Response> };
// crmPosted is external_manual. Never infer completion or mutate its D1 row.
export const crmPosted = 'external_manual';
export type MonitorEnv = {
  INTAKE: Reader;
  ALERT_OWNER?: Alert;
  // Independent read-only health collector. Counts include requests that
  // failed before an intake row could be created.
  HEALTH?: Alert;
  QUIET_MINUTES?: string;
  ERROR_WINDOW_MINUTES?: string;
  ERROR_THRESHOLD?: string;
  HEARTBEAT_MINUTES?: string;
  EFFECT_MINUTES?: string;
};

function limit(value: string | undefined, fallback: number) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1 || n > 525600) throw new Error('invalid threshold');
  return n;
}

export async function assess(env: MonitorEnv, now: number) {
  const since = (n: number) => new Date(now - n * 60000).toISOString();
  const quiet = limit(env.QUIET_MINUTES, 1440);
  const windowMinutes = limit(env.ERROR_WINDOW_MINUTES, 15);
  const threshold = limit(env.ERROR_THRESHOLD, 3);
  const heartbeat = limit(env.HEARTBEAT_MINUTES, 30);
  const age = limit(env.EFFECT_MINUTES, 60);
  const reasons: string[] = [];
  const counts = await env.INTAKE.prepare(`
    SELECT
      (SELECT count(*) FROM website_intake WHERE received_at BETWEEN ? AND ?) AS receipts,
      (SELECT count(*) FROM website_intake WHERE dispatch_state IN ('failed','unknown')
          AND dispatch_updated_at BETWEEN ? AND ?) AS transport_errors,
      (SELECT count(*) FROM website_intake WHERE dispatch_state IN ('disabled','dispatching','unknown','failed')
          AND dispatch_updated_at <= ?) AS transport_stalled,
      (SELECT count(*) FROM website_intake_effects
          WHERE effect IN ('owner','sheet') AND state='failed') AS failed_effects,
      (SELECT count(*) FROM website_intake_effects AS e
          JOIN website_intake AS i USING (website_lead_id)
          WHERE e.effect IN ('owner','sheet') AND e.state IN ('pending','retrying') AND e.updated_at <= ?
          AND (e.state='retrying' OR e.version>0 OR json_extract(i.canonical_payload_json,'$.callbackVersion')=1)
      ) AS overdue_effects,
      (SELECT count(*) FROM website_intake_effects
          WHERE effect IN ('owner','sheet') AND state='failed' AND attempt_count >= 3) AS dead_letters
  `).bind(since(quiet),since(0),since(windowMinutes),since(0),since(age),since(age)).first();
  if (!counts || Object.keys(counts).length !== 6 ||
    !Object.values(counts).every(n => Number.isSafeInteger(n) && n >= 0)) throw new Error('storage metrics');
  if (counts.receipts === 0) reasons.push('intake_silent');
  if (counts.transport_errors >= threshold) reasons.push('transport_spike');
  if (counts.transport_stalled) reasons.push('transport_stalled');
  if (counts.failed_effects || counts.overdue_effects) reasons.push('effects_need_review');
  if (counts.dead_letters) reasons.push('dead_letters');
  try {
    if (!env.HEALTH) throw new Error();
    const result = await env.HEALTH.fetch(new Request('https://health.invalid/counts?minutes=' + windowMinutes,
      {signal: AbortSignal.timeout(5000)}));
    if (!result.ok) throw new Error();
    const sample = await result.json() as {lastOkMs: number; errors: number};
    if (!Number.isSafeInteger(sample.errors) || sample.errors < 0 ||
      !Number.isSafeInteger(sample.lastOkMs) || sample.lastOkMs > now) throw new Error();
    if (sample.errors >= threshold) reasons.push('intake_error_spike');
    if (sample.lastOkMs <= now - heartbeat * 60000) reasons.push('health_silent');
  } catch {
    reasons.push('health_unavailable');
  }
  return {reasons,counts};
}

export async function check(env: MonitorEnv, now = Date.now()) {
  let report;
  try {report = await assess(env, now);}
  catch {report = {reasons:['monitor_query_or_config_failed'],counts:{}};}
  if (report.reasons.length) {
    if (!env.ALERT_OWNER) throw new Error('missing owner alert binding');
    // A receiver should deduplicate repeated scheduler deliveries in this bucket.
    const key = Math.floor(now / 900000) + '-' + report.reasons.join('-');
    const ack = await env.ALERT_OWNER.fetch(new Request('https://ops.invalid/intake-alert',{
      method:'POST', headers:{'content-type':'application/json','idempotency-key':key},
      body:JSON.stringify({...report,at:new Date(now).toISOString()}),signal:AbortSignal.timeout(5000)
    }));
    if (!ack.ok) throw new Error('owner alert was not accepted');
  }
  return report;
}

export default {
  async scheduled(controller: {scheduledTime:number}, env: MonitorEnv) {
    await check(env,controller.scheduledTime);
  }
};
