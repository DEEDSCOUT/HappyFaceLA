// Only synthesize fields from the locked harness formats. Browser output may
// contain private URLs, form fields, runtime exceptions and workflow commands.
const cases = new Set(['retry', 'reload', 'tabs', 'race', 'different', 'legacy', 'expired',
  'blocked-session', 'no-storage', 'stale-choice']);
const exceptions = new Set(['AssertionError', 'Error', 'TimeoutError', 'TargetClosedError',
  'IndexError', 'KeyError', 'TypeError', 'JSONDecodeError']);
const tags = new Set(['black corner', 'missing logo', 'runtime', 'console', 'socket',
  'unexpected GET', 'unexpected POST']);
const lines = value => typeof value === 'string'
  ? value.slice(0, 65536).split(/\r?\n/).filter(line => line.length <= 512) : [];

function recovery(stdout) {
  const failed = [];
  for (const line of lines(stdout)) {
    // intake-recovery.py prints a Python tuple. recovery-webkit.py prints fields.
    const match = /^FAIL \(0, '([a-z-]+)', '([a-zA-Z]+)', \[((?:\d{1,3}(?:, \d{1,3}){0,5})?)\]\)$/.exec(line)
      ?? /^FAIL 0 ([a-z-]+) ([a-zA-Z]+) \[((?:\d{1,3}(?:, \d{1,3}){0,5})?)\]$/.exec(line);
    if (!match || !cases.has(match[1])) continue;
    const [, scenario, type, frames] = match;
    failed.push({ scenario, type: exceptions.has(type) ? type : 'other',
      lines: frames ? frames.split(', ').map(Number) : [] });
    if (failed.length === cases.size) break;
  }
  return failed;
}

function pixels(stdout, stderr) {
  // A native capture may throw before its frame is printed. Count distinct
  // completed frames and retain only source line numbers for this harness.
  const frames = { chromium: 0, webkit: 0 };
  const seen = new Set();
  const failed = [];
  for (const line of lines(stdout)) {
    const match = /^((chromium|webkit)-(?:home|contact|hire)-([12])x-(?:100|200)) dark pixels (\d{1,5}) logo colors (\d{1,6}) \[(?: (.+) )?\]$/.exec(line);
    if (!match) continue;
    const [, frame, engine, dpr, dark, color, messages] = match;
    if (seen.has(frame) || Number(dark) > 10000 * dpr ** 2 || Number(color) > 36000 * dpr ** 2) continue;
    seen.add(frame);
    frames[engine]++;
    if (messages) {
      const errors = messages.split(', ').map(message => {
        const tag = /^'([^']+)'$/.exec(message)?.[1];
        return tags.has(tag) ? tag : 'other';
      });
      failed.push({ frame, dark: Number(dark), color: Number(color), errors: [...new Set(errors)] });
    }
  }
  const stack = new Set();
  for (const line of lines(stderr)) {
    const match = /\/tests\/api\/mobile-header-pixels\.mjs:(\d{1,3})(?::\d{1,3})?\)?$/.exec(line);
    if (match && line.includes('file:///')) stack.add(Number(match[1]));
    if (stack.size === 8) break;
  }
  return [{ frames, lines: [...stack] }, ...failed];
}

export function browserDiagnostics(id, stdout, stderr) {
  if (id === 'recovery' || id === 'recovery-webkit') return recovery(stdout);
  if (id === 'mobile-pixels') return pixels(stdout, stderr);
  return undefined;
}
