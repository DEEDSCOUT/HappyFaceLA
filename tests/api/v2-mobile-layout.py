"""Visual-only 360/390 checks. No real submission or analytics network."""
import asyncio, re, sys
from datetime import date, timedelta
from pathlib import Path
from playwright.async_api import async_playwright

base = sys.argv[1].rstrip('/')
assert re.fullmatch(r'http://127\.0\.0\.1:\d+|https://[a-f0-9]{8}\.happyfacesla\.pages\.dev',base)
routes = re.findall(r'^(/[a-z0-9/-]*)\n  Content-Security-Policy:', Path(sys.argv[2] if len(sys.argv)>2 else 'dist/_headers').read_text('utf8'),re.M)
assert len(set(routes)) == len(routes) == 32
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
        control=f.locator('[name='+k+']')
        if k in ('startTime','endTime'):
            assert await control.input_value()==''
            assert await control.evaluate("""el=>{
                const style=getComputedStyle(el), box=el.getBoundingClientRect();
                const ctx=document.createElement('canvas').getContext('2d');
                ctx.font=style.font;
                const room=el.clientWidth-parseFloat(style.paddingLeft)-parseFloat(style.paddingRight)-24;
                return box.left>=0 && box.right<=innerWidth && box.height>=44 &&
                    [...el.options].every(o=>ctx.measureText(o.text).width<=room);
            }"""),(path,k)
            await control.select_option(v)
        else: await control.fill(v)
    if planner: await f.locator('[data-next]').click()
    await f.locator('[name=children]').fill('40')
    if planner:
        assert await f.locator('[data-mix],[data-staffing]').count()==0
        assert await f.locator('[name=allServices][type=hidden][value=yes]').count()==1
        assert await f.locator('[name=staffingModel][type=hidden][value=multi_skill]').count()==1
    else:
        await f.locator('[name=allServices][value=yes]').check()
        labels=f.locator('[data-mix] label')
        assert await labels.count()==5 and await f.locator('[data-mix] select').count()==0
        for item in await labels.all():
            assert await item.evaluate(bounds) and (await item.bounding_box())['height']>=44,(path,'radio')
        for item in await f.locator('[data-mix] legend').all():
            assert await item.evaluate(bounds),(path,'question')
        await f.locator('[name=staffingModel][value=dedicated_stations]').check()
    if planner: await f.locator('[data-next]').click()
    assert ('3 artists' if planner else '4 artists') in await f.locator('[data-options]').inner_text()
    if planner:
        cards=f.locator('[data-options] label')
        assert await cards.count()==3
        for item in await cards.all():
            assert await item.evaluate(bounds) and (await item.bounding_box())['height']>=44,(path,'coverage')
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
            phone=p.locator('body > header a[data-track-event=sms_click]')
            if path=='/booking-confirmed/':
                # This standalone noindex document has no site header. Still check page width and errors.
                assert await p.locator('header').count()==0
            else:
                assert await phone.count()==1, (path,'missing CTA')
                assert await phone.evaluate(bounds),(path,'phone clipping')
                assert await phone.get_attribute('href')=='sms:+13108002860'
                assert ' '.join((await phone.inner_text()).split())==('Text us' if path=='/hire-face-painter-los-angeles/' else 'Text (310) 800-2860'),path
                assert await phone.evaluate("""a=>a.getBoundingClientRect().height>=44 && a.getBoundingClientRect().left >= document.querySelector('body > header a[href="/"] img').getBoundingClientRect().right"""),path
            assert not await p.locator('a[href^="tel:" i],[data-track-event="phone_click"]').count(),path
            sticky=p.locator('[data-mobile-actions] a')
            if path in {'/booking-confirmed/', '/plan-my-party/'}:
                assert not await sticky.count(),path
            else:
                assert await sticky.all_inner_texts()==['Text','Plan My Party'],path
                assert await sticky.first.get_attribute('href')=='sms:+13108002860'
                assert await sticky.last.get_attribute('href')=='/plan-my-party/'
                left,right=await sticky.first.bounding_box(),await sticky.last.bounding_box()
                assert left['x']+left['width']<=right['x'] and left['y']==right['y'],path
                assert abs(left['width']-right['width'])<1 and min(left['height'],right['height'])>=44,path
                for action in await sticky.all():
                    assert await action.evaluate(bounds),(path,'sticky clipping')
            for link in await p.locator('a[href^="sms:"]:visible').all():
                assert await link.get_attribute('data-track-event')=='sms_click',path
                assert await link.evaluate('a=>a.parentElement.querySelectorAll(\'a[href^="sms:"]\').length===1'),path
            if path=='/hire-face-painter-los-angeles/':
                actions=p.locator('main a[href="#availability-form"]').filter(has_text='Check Availability').first.locator('..').locator('a')
                assert await actions.all_inner_texts()==['Text (310) 800-2860','Check Availability']
                for action in await actions.all():assert await action.evaluate(bounds),(path,'Hire clipping')
                assert (await actions.first.bounding_box())['y']==(await actions.last.bounding_box())['y'],(path,'Hire wrapping')
            assert await p.evaluate('innerWidth==='+str(width)+' && document.documentElement.scrollWidth<=innerWidth'),(path,'overflow')
            gap=await inspect(p,path) if path in primary else None
            if path=='/plan-my-party/':
                # The second quote form lives in an initially collapsed details element.
                await p.locator('.v2-quick summary').click()
            for form in await p.locator('form[data-intake-v2]').all():
                method=form.locator('[name=preferredContactMethod]')
                phone_field=form.locator('[name=phone]')
                assert await method.locator('option').all_text_contents()==['Email','Text'],path
                await method.select_option('text')
                assert await phone_field.evaluate('n=>n.required && n.validity.valueMissing'),path
                await method.select_option('email')
                assert await phone_field.evaluate('n=>!n.required && n.validity.valid'),path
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
    print(width,'32/32, 31 header targets, 30 sticky pairs, 9 preference toggles, 0 clipped CTA or overflow, 4/4 forms, 0 errors, gap',min(gaps),max(gaps),'CLS',max((t[0] for t in rows if t[0] is not None), default='unavailable'),flush=True)
    await c.close()

async def main():
    async with async_playwright() as pw:
        browser=await pw.chromium.launch()
        for width in [360,390]:await audit(browser,width)
        await browser.close()
asyncio.run(main())
