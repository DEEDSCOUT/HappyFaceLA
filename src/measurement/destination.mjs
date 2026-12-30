import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

// SHA-256 of the four approved public fields derived from the deployed 47f7e4b2.
const expected = 'fVj9ZdivLE+wLFWY5P0EJTNy/OjLCRVdB8X61ki6b6U=';
const measurement = 'G-7NH6RY78TK';
const preview = 'https://hfla-staging-preview.pages.dev';
const text = path => readFileSync('artifacts/seo_baseline/raw/' + path, 'utf8');

// Resolve only the approved public campaign ID at build time. Pin the ID/name
// pair against the launch record so another campaign cannot inherit its label.
/** @returns {string} */
function approvedCampaignId() {
  const source = 'artifacts/google_ads_final_launch_state_2026-05-31.json';
  const {campaign_id: id, campaign_name: name} = JSON.parse(readFileSync(source, 'utf8'));
  const pin = createHash('sha256').update(JSON.stringify([id, name])).digest('base64');
  if (typeof id !== 'string' || pin !== 'EmODmZ4A1YGkRUK7jh5hu8qRy3h8eHkEdGL7nKdfINs=') {
    throw Error('Public campaign drift');
  }
  return id;
}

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
  // A copied production binding must not put the loader or collector CSP into
  // a Pages preview. Keep local production-mode qualification possible without
  // Pages metadata. A partial or malformed Pages environment fails closed.
  const pages = ['CF_PAGES','CF_PAGES_BRANCH','CF_PAGES_URL','CF_PAGES_COMMIT_SHA']
    .some(key => Object.hasOwn(env,key));
  const release = !pages || (env.CF_PAGES === '1' && env.CF_PAGES_BRANCH === 'main');
  if (production && release && !env.HFLA_LOCAL_DEMO && !env.HFLA_VISUAL_PREVIEW)
    return {mode: 'production', ...approvedDestination(), campaignId: approvedCampaignId()};
  return {mode: stage ? 'capture' : 'off', measurement, script: undefined, queue: undefined, collector: undefined};
}
