"""Visual-only 360/390 checks. No real submission or analytics network."""
import asyncio, re, sys
from datetime import date, timedelta
from pathlib import Path
from playwright.async_api import async_playwright

base = sys.argv[1].rstrip('/')
assert re.fullmatch(r'http://127\.0\.0\.1:\d+|https://[a-f0-9]{8}\.happyfacesla\.pages\.dev',base)
routes = re.findall(r'^(/[a-z0-9/-]*)\n  Content-Security-Policy:', Path(sys.argv[2] if len(sys.argv)>2 else 'dist/_headers').read_text('utf8'),re.M)
assert len(set(routes)) == len(routes) == 33
primary={'/contact/','/hire-face-painter-los-angeles/','/packages/','/plan-my-party/'}
assert primary.issubset(routes)
bounds="""e=>{
 const b=e.getBoundingClientRect(),r=document.createRange();
 r.selectNodeContents(e);
 const rects=Array.from(r.getClientRects());
 return b.width>0 && b.left>=-0.5 && b.right<=innerWidth+0.5
 && e.scrollWidth<=e.clientWidth+1 && e.scrollHeight<=e.clientHeight+1
 && rects.length>0 && rects.every(t=>t.left>=b.left-1 && t.right<=b.right+1 && t.top>=b.top-1 && t.bottom<=b.bottom+1);
}"""
async def inspect(page,path):
    planner = path=='/plan-my-party/'
    f=page.locator('form[data-planner]' if planner else 'form[data-intake-v2]')
    assert await f.count()==1 and await f.get_attribute('data-demo') is not None
    if path=='/contact/':
        await f.locator('[name=inquiryType][value=quote]').check()
    if path in ('/packages/','/hire-face-painter-los-angeles/'):
        card=page.get_by_role('heading',name='Service areas',exact=True).locator('..')
        chips=card.locator('li')
        assert [t.strip() for t in await chips.all_text_contents()]==['Greater Los Angeles','Westside & Malibu','South Bay & Palos Verdes','San Fernando Valley','San Gabriel Valley','Long Beach & Coastal','Orange County','Ventura County']
        assert '5-digit ZIP' in (await card.inner_text())
        for chip in await chips.all():assert await chip.evaluate(bounds),(path,'chip')
    await f.locator('[name=eventType]').select_option('birthday-party')
    for service in ('face-painting','balloon-twisting'):
        await f.locator('[name=services][value="'+service+'"]').check()
    if planner: await f.locator('[data-next]').click()
    for k,v in [('eventDate',(date.today()+timedelta(days=80)).isoformat()),('startTime','15:00'),('endTime','17:00'),('city','Synthetic'),('zip','90001')]:
        await f.locator('[name='+k+']').fill(v)
    if planner: await f.locator('[data-next]').click()
    await f.locator('[name=children]').fill('40')
    await f.locator('[name=allServices][value=yes]').check()
    labels=f.locator('[data-mix] label')
    assert await labels.count()==5 and await f.locator('[data-mix] select').count()==0
    for item in await labels.all():
        assert await item.evaluate(bounds) and (await item.bounding_box())['height']>=44,(path,'radio')
    for item in await f.locator('[data-mix] legend').all():
        assert await item.evaluate(bounds),(path,'question')
    await f.locator('[name=staffingModel][value=dedicated_stations]').check()
    if planner: await f.locator('[data-next]').click()
    assert '4 artists' in await f.locator('[data-options]').inner_text()
    await f.locator('[name=coverageChoice][value=recommended]').check()
    if planner:await f.locator('[data-next]').click()
    gap=await f.evaluate("""el=>{
       const node=el.querySelector('[data-challenge]'),r=document.createRange();
       r.selectNodeContents(node);
       return el.querySelector('[data-disclaimer]').getBoundingClientRect().top-r.getBoundingClientRect().bottom
    }""")
    assert 0<=gap<=30,(path,gap)
    assert await page.evaluate('document.documentElement.scrollWidth<=innerWidth'),path
    return round(gap,2)

async def audit(browser,width):
    c=await browser.new_context(viewport={'width':width,'height':844},is_mobile=True,has_touch=True,service_workers='block')
    c.set_default_timeout(12500)
    unexpected=[]
    async def guard(r):
        if r.request.method=='GET' and r.request.url.startswith(base+'/'):return await r.continue_()
        unexpected.append(r.request.method)
        await r.abort()
    await c.route('**/*',guard)
    await c.add_init_script("""window.violations=0;window.cls=0;
      addEventListener('securitypolicyviolation',()=>window.violations++);
      if(PerformanceObserver.supportedEntryTypes.includes('layout-shift'))new PerformanceObserver(l=>{for(const e of l.getEntries())if(!e.hadRecentInput)window.cls+=e.value}).observe({type:'layout-shift',buffered:true})""")
    sem=asyncio.Semaphore(4)
    async def visit(path):
        async with sem:
            p=await c.new_page()
            errors=[]
            p.on('console',lambda m:errors.append(m.type) if m.type=='error' else None)
            p.on('pageerror',lambda _:errors.append('runtime'))
            response=await p.goto(base+path)
            assert response and response.status==200 and p.url==base+path,path
            await p.evaluate('document.fonts.ready')
            await p.wait_for_timeout(400)
            phone=p.locator('body > header a[data-track-event=phone_click]')
            if path=='/booking-confirmed/':
                # This standalone noindex document has no site header. Still check page width and errors.
                assert await p.locator('header').count()==0
            else:
                assert await phone.count()==1, (path,'missing CTA')
                assert await phone.evaluate(bounds),(path,'phone clipping')
                assert await phone.evaluate("""a=> a.innerText.includes('Call/Text') && a.innerText.replace(/\\D/g,'').endsWith('3108002860') && a.getBoundingClientRect().height>=44 && a.getBoundingClientRect().left >= document.querySelector('body > header a[href="/"] img').getBoundingClientRect().right"""),path
            assert await p.evaluate('innerWidth==='+str(width)+' && document.documentElement.scrollWidth<=innerWidth'),(path,'overflow')
            gap=await inspect(p,path) if path in primary else None
            cls,violations=await p.evaluate("[PerformanceObserver.supportedEntryTypes.includes('layout-shift') ? window.cls : null,window.violations]")
            if cls is not None: assert cls<0.00005, (path,'layout shift',cls)
            assert not errors and not violations, (path,errors,violations)
            await p.close()
            return cls,gap
    rows=await asyncio.gather(*(visit(path) for path in routes),return_exceptions=True)
    faults=[(path,type(row).__name__,str(row)[:95]) for path,row in zip(routes,rows) if isinstance(row,Exception)]
    if faults:
        await c.close()
        raise AssertionError(faults)
    assert not unexpected, unexpected
    gaps=[t[1] for t in rows if t[1] is not None]
    print(width,'33/33, 32 header targets, 0 clipped CTA or overflow, 4/4 forms, 0 errors, gap',min(gaps),max(gaps),'CLS',max((t[0] for t in rows if t[0] is not None), default='unavailable'),flush=True)
    await c.close()

async def main():
    async with async_playwright() as pw:
        browser=await pw.chromium.launch()
        for width in [360,390]:await audit(browser,width)
        await browser.close()
asyncio.run(main())
