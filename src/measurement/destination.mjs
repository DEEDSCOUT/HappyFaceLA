import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

// SHA-256 of the four approved public fields derived from the deployed 47f7e4b2.
const expected = 'fVj9ZdivLE+wLFWY5P0EJTNy/OjLCRVdB8X61ki6b6U=';
const measurement = 'G-7NH6RY78TK';
const preview = 'https://hfla-staging-preview.pages.dev';
const text = path => readFileSync('artifacts/seo_baseline/raw/' + path, 'utf8');

// Import only the reviewed public bootstrap, queue name and collector origin.
// Never forward a Lighthouse request, query string, client ID or referrer.
// An incomplete checkout cannot generate a delivery-enabled deployment.
export function approvedDestination() {
  const layout = text('html/contact.html');
  const script = layout.match(/<script async src="([^"]+)"><\/script>/)?.[1];
  const queue = layout.match(/window\.(\w+) = window\.\1 \|\| \[\];/)?.[1];
  if (!script || !queue) throw Error('Missing pinned public bootstrap');
  const url = new URL(script);
  if (url.protocol !== 'https:' || url.search !== '?id=' + measurement) throw Error('Unexpected measurement ID');
  const report = JSON.parse(text('lighthouse/contact_desktop_run1.json'));
  const origins = new Set();
  for (const {url} of report.audits['network-requests'].details.items) {
    const target = new URL(url);
    if (target.protocol === 'https:' && target.pathname === '/g/collect') origins.add(target.origin);
  }
  if (origins.size !== 1) throw Error('Missing or ambiguous collector origin');
  const destination = { script, queue, collector: [...origins][0], measurement };
  if (createHash('sha256').update(JSON.stringify(destination)).digest('base64') !== expected) {
    throw Error('Public destination drift');
  }
  return Object.freeze(destination);
}

export function measurementBuild(env = process.env) {
  const stage = env.HFLA_CPF_PREVIEW_ORIGIN;
  const production = env.HFLA_CPF_PRODUCTION_GOOGLE;
  if (stage && stage !== preview) throw Error('Unapproved capture origin');
  if (production && production !== 'approved') throw Error('Unrecognized delivery selection');
  if (production && stage) throw Error('Mutually exclusive measurement modes');
  if (production) return {mode: 'production', ...approvedDestination()};
  return {mode: stage ? 'capture' : 'off', measurement, script: undefined, queue: undefined, collector: undefined};
}
