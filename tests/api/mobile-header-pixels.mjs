// With Playwright Python 1.58 installed, run against the mobile-cta-reach test build:
// node tests/api/mobile-header-pixels.mjs .astro/mobile-v2 .agent/mobile-paint
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {join, resolve, sep} from 'node:path';
import {policyForHtml} from '../../scripts/compile-csp.mjs';

const require = createRequire(import.meta.url);
const driver = execFileSync('python', ['-c',
  "from pathlib import Path; import playwright; print(Path(playwright.__file__).parent / 'driver/package')"
], {encoding:'utf8'}).trim();
const pw = require(driver);
const {PNG} = require(join(driver, 'lib/utilsBundle.js'));
const root = resolve(process.argv[2]), out = resolve(process.argv[3]);
const origin = 'https://screen.example.test';
const viewport = {width:360, height:800};
const widget = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
const routes = {home:'/', contact:'/contact/', hire:'/hire-face-painter-los-angeles/'};
mkdirSync(out, {recursive:true});

async function capture(page, engine) {
  if (engine !== 'webkit') return page.screenshot({scale:'device', caret:'initial'});
  // The default WebKit screenshot helper inserts an inline stylesheet, which
  // conflicts with the real CSP. Read the same native PNG without that helper.
  const session = page._connection.toImpl(page).delegate._session;
  const {dataURL} = await session.send('Page.snapshotRect', {
    x:0, y:0, ...viewport, coordinateSystem:'Viewport', omitDeviceScaleFactor:false
  });
  assert.ok(dataURL.startsWith('data:image/png;base64,'));
  return Buffer.from(dataURL.split(',')[1], 'base64');
}

async function inspect(browser, engine, name, dpr, font) {
  const id = engine + '-' + name + '-' + dpr + 'x-' + font;
  const path = routes[name], errors = [];
  const html = readFileSync(join(root, path, 'index.html'), 'utf8');
  assert.ok(html.includes('data-cpf-mode="off"'));
  if (name !== 'home') assert.deepEqual([...html.matchAll(/data-sitekey="([^"]*)"/g)].map(m=>m[1]), ['local-test-only']);
  const context = await browser.newContext({viewport, deviceScaleFactor:dpr, isMobile:true,
    hasTouch:true, serviceWorkers:'block', reducedMotion:'reduce'});
  try {
    await context.routeWebSocket('**/*', socket=>{errors.push('socket'); return socket.close()});
    await context.route('**/*', route=>{
      const req = route.request();
      const url = new URL(req.url());
      if (req.method() === 'GET' && url.href === widget)
        return route.fulfill({contentType:'application/javascript',body:
          "window.turnstile={render(slot,options){options.callback('synthetic');return 'local'}}"});
      if (req.method() === 'GET' && url.origin === origin) {
        if (url.pathname === path) return route.fulfill({body:html, contentType:'text/html; charset=utf-8',
          headers:{'Content-Security-Policy':policyForHtml(html)}});
        if (url.pathname === '/api/google-reviews') return route.fulfill({json:{reviews:[]}});
        const file = resolve(root, url.pathname.slice(1));
        if (file.startsWith(root+sep) && /\.(css|js|webp|png|ico|jpe?g|svg|woff2)$/.test(file))
          return route.fulfill({path:file});
      }
      errors.push('unexpected ' + req.method());
      return route.abort();
    });
    const page = await context.newPage();
    page.on('pageerror', ()=>errors.push('runtime'));
    page.on('console', m=>{if(m.type()==='error')errors.push('console')});
    await page.goto(origin + path);
    const logo = await page.evaluate(async scale=>{
      if (scale !== 100) document.documentElement.style.fontSize = scale + '%';
      const image = document.querySelector('body > header img');
      await image.decode();
      await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
      const b = image.getBoundingClientRect();
      return {left:b.left, top:b.top, width:b.width, height:b.height,
        hit:document.elementFromPoint(b.x+b.width/2,b.y+b.height/2) === image};
    }, font);
    const png = await capture(page, engine);
    writeFileSync(join(out, id+'.png'), png);
    const {width, height, data} = PNG.sync.read(png);
    assert.equal(width, viewport.width*dpr);
    assert.equal(height, viewport.height*dpr);
    let black = 0, color = 0;
    for (let y=0; y<100*dpr; y++) for (let x=0; x<width; x++) {
      const i=(width*y+x)*4, r=data[i], g=data[i+1], b=data[i+2];
      if (x<100*dpr && Math.max(r,g,b)<12) black++;
      if (x/dpr>=logo.left && x/dpr<logo.left+logo.width && y/dpr>=logo.top &&
          y/dpr<logo.top+logo.height && Math.max(r,g,b)-Math.min(r,g,b)>40) color++;
    }
    // Allow individual dark glyphs but never a large solid tile over the mark.
    if (black > 500*dpr*dpr) errors.push('black corner');
    if (!logo.hit || color<100*dpr*dpr) errors.push('missing logo');
    console.log(id, 'dark pixels', black, 'logo colors', color, errors);
    return {id, black, color, logo, errors};
  } finally {
    await context.close();
  }
}

const results = [];
for (const engine of ['chromium','webkit']) {
  const browser = await pw[engine].launch();
  try {
    for (const dpr of [1,2]) for (const font of [100,200])
      results.push(...await Promise.all(Object.keys(routes).map(name=>inspect(browser, engine, name, dpr, font))));
  } finally {
    await browser.close();
  }
}
writeFileSync(join(out,'results.json'), JSON.stringify(results,null,2));
assert.equal(results.length,24);
assert.deepEqual(results.filter(r=>r.errors.length).map(r=>r.id), []);
