// Browser imports can cross a Pages switch in either direction. Keep the same
// static closure on both builds. Never publish the other build's HTML or config.
import { execFileSync } from 'node:child_process';
import { legacyBuild, retain, stage } from './retained-bridge.mjs';
import { lstatSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const selected = stage(process.env);
const ui = process.env.HFLA_QUOTE_UI;
if (ui !== undefined && ui !== 'previous') throw Error('Unknown quote UI selection');
if (ui === 'previous' && (selected !== 2 || process.env.HFLA_INTAKE_V2_ENABLED !== 'true' ||
    !process.env.PUBLIC_TURNSTILE_SITE_KEY?.trim() || process.env.HFLA_LOCAL_DEMO ||
    process.env.HFLA_VISUAL_PREVIEW || process.env.HFLA_CPF_PREVIEW_ORIGIN ||
    process.env.HFLA_CPF_PRODUCTION_GOOGLE !== 'approved')) {
  throw Error('Previous quote UI requires the same verified V2 release configuration');
}
const active = selected === 2 ? 'v2' : 'v1';
const visual = selected === 2 && process.env.CF_PAGES === '1' &&
  process.env.CF_PAGES_BRANCH === 'event-platform/phase2c-retained-assets';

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
try {
  const graphs = {}, paired = new Map();
  const legacy = selected === 0 ? 'dist' : join(scratch,'prior');
  for (const mode of ['v1','v2']) {
    const dest = selected !== 0 && active === mode ? 'dist' : join(scratch, mode);
    const env = {...process.env,HFLA_INTAKE_V2_ENABLED:String(mode === 'v2')};
    if (visual && mode === 'v2') env.HFLA_VISUAL_PREVIEW = '1';
    const built = build(mode,env,dest);
    graphs[mode] = [...built.keys()].sort();
    for (const [path,bytes] of built) {
      if (paired.has(path) && !paired.get(path).equals(bytes)) throw Error('Hashed asset collision: '+path);
      paired.set(path,bytes);
    }
  }
  const previousUI = legacyBuild(legacy, ui === 'previous');
  copyFileSync('public/_headers', 'dist/_headers');
  const retained = retain(legacy,graphs,paired,selected);
  if (previousUI) {
    retained.sourceRevision = previousUI.sourceRevision;
    retained.graphs.v2 = previousUI.graph;
  }
  execFileSync(process.execPath,['scripts/build-manifest.mjs'],{stdio:'inherit'});
  const {gitCommit:revision} = JSON.parse(readFileSync('dist/build-manifest.json','utf8'));
  const catalog = JSON.stringify({version:1,revision,mode:active,...retained})+'\n';
  // Pages bundles this private input in the exact-path Function. Never upload
  // a static copy that could populate the preservation cache on a fallback.
  // Pages' hosted bundler predates JSON import attributes. Export the exact
  // bytes as a JS string literal instead of relying on its JSON loader.
  writeFileSync('.astro/release-manifest.mjs','export default '+JSON.stringify(catalog)+';\n');
  if (Object.hasOwn(process.env, 'CF_PAGES')) {
    if (process.env.CF_PAGES !== '1' || readdirSync('dist').includes('release-manifest.json'))
      throw Error('Unexpected Pages packaging for release manifest');
  } else {
    // The offline verification tools pin each build from its local directory.
    writeFileSync('dist/release-manifest.json',catalog,{flag:'wx'});
  }
  console.log('Verified retained _astro inventory',selected,active,Object.keys(retained.assets).length);
} finally {
  rmSync(scratch, {recursive:true, force:true});
}
