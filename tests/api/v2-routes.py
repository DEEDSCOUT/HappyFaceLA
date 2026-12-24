"""Read-only desktop and mobile checks for an isolated visual build, never production."""
import asyncio, re, sys
from pathlib import Path
from playwright.async_api import async_playwright

base = sys.argv[1].rstrip('/')
assert re.fullmatch(r'http://127\.0\.0\.1:\d+|https://[a-f0-9]{8}\.happyfacesla\.pages\.dev',base)
routes = re.findall(r'^(/[a-z0-9/-]*)\n  Content-Security-Policy:', Path(sys.argv[2] if len(sys.argv)>2 else 'dist/_headers').read_text('utf8'),re.M)
assert len(set(routes)) == len(routes) == 32
async def capture(browser,mobile):
    context = await browser.new_context(is_mobile=mobile, has_touch=mobile, viewport={'width':390 if mobile else 1360,'height':844 if mobile else 900}, service_workers='block')
    context.set_default_timeout(15000)
    async def isolate(route):
        req = route.request
        if req.method == 'GET' and req.url.startswith(base+'/'):
            await route.continue_()
        else:
            await route.abort()
    await context.route('**/*',isolate)
    await context.add_init_script("""window.violations=0;window.cls=0;
      addEventListener('securitypolicyviolation',()=>window.violations++);
      new PerformanceObserver(l=>{for(const e of l.getEntries())if(!e.hadRecentInput)window.cls+=e.value}).observe({type:'layout-shift',buffered:true})""")
    semaphore = asyncio.Semaphore(4)
    async def visit(path):
        async with semaphore:
            p = await context.new_page()
            errors=[]
            p.on('console',lambda msg: errors.append('console') if msg.type=='error' else None)
            p.on('pageerror',lambda exc:errors.append('runtime'))
            response = await p.goto(base+path)
            assert response and response.status==200 and p.url == base+path,(path,response.status)
            csp = response.headers.get('content-security-policy','')
            assert 'script-src' in csp, path
            await p.wait_for_timeout(450)
            forms = await p.locator('form').evaluate_all("""fs=>fs.map(f=>[f.method,f.getAttribute('action'),f.hasAttribute('data-demo'),f.hasAttribute('data-mounted')])""")
            for method,action,demo,mounted in forms:
                assert method=='post' and action in ('/api/testimonial','/api/lead','/api/quote-request'),(path,action)
                if action!='/api/testimonial':
                    assert demo and mounted and "form-action 'none'" in csp, path
            area=path.startswith('/service-areas/')
            if area:
                robots=await p.locator('meta[name=robots]').get_attribute('content')
                assert robots.replace(' ','')=='noindex,nofollow',path
            cls,violations=await p.evaluate('[window.cls,window.violations]')
            if errors or violations or cls>0: print(path,errors,violations,round(cls,6),flush=True)
            assert not errors and not violations,path
            await p.close()
            return len(forms),area,cls
    rows=await asyncio.gather(*(visit(path) for path in routes))
    assert sum(t[0] for t in rows)==10 and sum(t[1] for t in rows)==8
    print('mobile' if mobile else 'desktop','32/32, CSP/console/runtime 0/0/0, 10 POST, 8 excluded, peak CLS %.6f'%max(t[2] for t in rows),flush=True)
    await context.close()

async def main():
    async with async_playwright() as pw:
        api=await pw.request.new_context()
        sitemap=await api.get(base+'/sitemap-0.xml',max_redirects=0)
        urls=re.findall(r'<loc>(.*?)</loc>',await sitemap.text())
        assert sitemap.status==200 and len(set(urls))==len(urls)==19 and not any('/service-areas/' in url for url in urls)
        if base.startswith('https:'):
            # Pages, unlike the local static server, evaluates _redirects.
            for suffix in ('', '/'):
                path = '/soccer-fan-face-painting-los-angeles' + suffix
                redirect = await api.get(base+path, max_redirects=0)
                assert redirect.status == 301 and redirect.headers.get('location') in ('/services/', base+'/services/'), path
            target = await api.get(base+'/services/', max_redirects=0)
            assert target.status == 200 and 'text/html' in target.headers.get('content-type', '')
            print('Preview direct 301 on both retired paths, Services 200')
            result=await api.get(base+'/api/create-checkout-session',max_redirects=0)
            assert result.status==503 and (await result.json())['code']=='checkout_unavailable'
            print('Preview Checkout 503')
        print('19 sitemap URLs')
        await api.dispose()
        browser=await pw.chromium.launch()
        for mobile in [False,True]:
            await capture(browser,mobile)
        await browser.close()
asyncio.run(main())
