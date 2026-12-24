// Browser imports can cross a Pages switch in either direction. Keep the same
// static closure on both builds. Never publish the other build's HTML or config.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const flag = process.env.HFLA_INTAKE_V2_ENABLED;
if (flag !== undefined && !['true', 'false'].includes(flag)) throw Error('Invalid intake mode');
const preview = process.env.CF_PAGES === '1' && flag === undefined &&
  ['event-platform/phase2c-planner-v2','event-platform/phase2c-asset-continuity'].includes(process.env.CF_PAGES_BRANCH);
const active = flag === 'true' || preview ? 'v2' : 'v1';
const other = active === 'v1' ? 'v2' : 'v1';

function build(mode, env, dir) {
  // A separate process avoids retaining Vite aliases and SSR modules across modes.
  execFileSync(process.execPath, ['node_modules/astro/bin/astro.mjs', 'build', '--outDir', dir], {stdio:'inherit', env});
  const html = readFileSync(join(dir,'plan-my-party/index.html'), 'utf8');
  if (html.includes('data-intake-v2') !== (mode === 'v2')) throw Error('Unexpected planner mode');
  const files = new Map();
  const root = join(dir,'_astro');
  for (const name of readdirSync(root, {recursive:true}).sort()) {
    const path = join(root, name);
    const stat = lstatSync(path);
    if (stat.isDirectory()) continue;
    const key = '/_astro/' + name.replaceAll('\\','/');
    if (!stat.isFile() || !/^\/_astro\/[\w./-]+\.(js|mjs|css|png|webp|avif|jpe?g|svg|woff2?)$/.test(key))
      throw Error('Unexpected file in client assets');
    files.set(key, readFileSync(path));
  }
  if (![...files.keys()].some(k => k.endsWith('.js'))) throw Error('Empty client build');
  return files;
}

// Keep the inactive output outside the upload tree, even on an interrupted build.
// Astro resolves source images relative to the project on a cold build.
mkdirSync('.astro', {recursive:true});
const scratch = mkdtempSync(join(process.cwd(), '.astro', 'hfla-paired-'));
let sibling;
try {
  sibling = build(other, {...process.env, HFLA_INTAKE_V2_ENABLED:String(other === 'v2')}, scratch);
} finally {
  rmSync(scratch, {recursive:true, force:true});
}
const selected = build(active, process.env, 'dist');
const graphs = {v1:[], v2:[]};
graphs[other] = [...sibling.keys()].sort();
graphs[active] = [...selected.keys()].sort();
for (const [key, bytes] of sibling) {
  if (selected.has(key)) {
    if (!selected.get(key).equals(bytes)) throw Error('Hashed asset collision: ' + key);
  } else {
    const path = 'dist' + key;
    mkdirSync(dirname(path), {recursive:true});
    writeFileSync(path, bytes, {flag:'wx'});
  }
}
const assets = {};
for (const key of [...new Set([...graphs.v1,...graphs.v2])].sort()) {
  const bytes = readFileSync('dist' + key);
  if (!bytes.equals(selected.get(key) ?? sibling.get(key))) throw Error('Asset verification failed: ' + key);
  assets[key] = createHash('sha256').update(bytes).digest('hex');
}
execFileSync(process.execPath, ['scripts/build-manifest.mjs'], {stdio:'inherit'});
const {gitCommit:revision} = JSON.parse(readFileSync('dist/build-manifest.json','utf8'));
writeFileSync('dist/asset-manifest.json', JSON.stringify({version:1, revision, mode:active, assets, graphs}) + '\n');
console.log('Verified paired _astro inventory', active, Object.keys(assets).length);
