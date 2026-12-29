"""Local isolated planner UI proof. No remote origin, submissions or credentials."""
from playwright.sync_api import sync_playwright
from pathlib import Path
from datetime import date,timedelta
from urllib.parse import urlsplit
import sys, re, json
base='http://127.0.0.1:4398'
offline=Path(sys.argv[1]).resolve().as_uri() if len(sys.argv)>1 else None
date_str=(date.today()+timedelta(days=65)).isoformat()
clock="""window.cls=0;window.csp=0;addEventListener('securitypolicyviolation',()=>window.csp++);
if(PerformanceObserver.supportedEntryTypes?.includes("layout-shift"))new PerformanceObserver(l=>{for(const e of l.getEntries())if(!e.hadRecentInput)window.cls+=e.value}).observe({type:'layout-shift',buffered:true})"""
def check_receipt(form):
 # Visibility alone permits off-screen text or text behind a sticky header.
 assert form.locator('[data-success]').evaluate("""el=>{
  const r=el.getBoundingClientRect();
  return document.activeElement===el && r.top>=0 && r.bottom<=innerHeight &&
   [r.top + 12, r.top + r.height / 2, r.bottom - 12].every(y=>
     el.contains(document.elementFromPoint(r.left+r.width/2,y)));
 }""")

def check_mix(form,answer,staffing='multi_skill'):
 # The native fallback must submit a single answer for each question.
 assert form.evaluate("""form => {
  const data = new FormData(form);
  return [data.getAll('allServices'), data.getAll('staffingModel')];
 }""") == [[answer],[staffing]]

def automatic(form):
 assert form.evaluate("f=>f.hasAttribute('data-auto-coverage')")
 assert form.locator('[data-mix],[data-staffing],[name=allServices]:required,[name=staffingModel]:required').count()==0
 assert form.locator('[type=hidden][name=allServices],[type=hidden][name=staffingModel]').count()==2
 check_mix(form,'yes')

def choose_mix(form,answer,staffing='multi_skill'):
 def group(name,values):
  radios=form.locator(f'[type="radio"][name="{name}"]')
  assert radios.evaluate_all('(els)=>els.map(el=>el.value)')==values
  assert radios.evaluate_all("""els=>els.every((el,i)=>{
   const card=el.closest('label'),text=card.querySelector('span'),box=card.getBoundingClientRect();
   return !!el.closest('fieldset').querySelector('legend') && box.height>=44 &&
    text.scrollWidth<=text.clientWidth+1 && text.scrollHeight<=text.clientHeight+1 &&
    (!i || box.top>=els[i-1].closest('label').getBoundingClientRect().bottom-1);
  })""")
 group('allServices',['yes','no','unsure'])
 assert not form.locator('[name=allServices]:checked').count()
 assert form.locator('[data-staffing]').is_hidden()
 form.locator(f'[name=allServices][value="{answer}"]').check()
 if answer=='yes':
  group('staffingModel',['multi_skill','dedicated_stations'])
  assert form.locator('[name=staffingModel][value=multi_skill]').is_checked()
  form.locator(f'[name=staffingModel][value="{staffing}"]').check()
 else:assert form.locator('[data-staffing]').is_hidden()
 check_mix(form,answer,staffing)

def test(browser,mobile,run,services,n,expected,blocked=False,full=False,time='17:00',reload=False,local=None):
 errors=[]
 c=browser.new_context(viewport={'width':390 if mobile else 1360,'height':844 if mobile else 920},is_mobile=mobile,has_touch=mobile,service_workers='block')
 c.set_default_timeout(4400)
 p=c.new_page()
 p.on('console',lambda m:errors.append(m.type) if m.type=='error' else None)
 p.on('pageerror',lambda m:errors.append(m.name))
 def guard(r):
  req=r.request
  if (local and req.url==local or not local and req.url.startswith(base+'/')) and req.method=='GET':return r.continue_()
  errors.append('egress');r.abort()
 c.route('**/*',guard)
 p.add_init_script(clock)
 if blocked:p.add_init_script("""for (const name of ["localStorage","sessionStorage"])Object.defineProperty(window,name,{get(){throw new DOMException("denied","SecurityError")}})""")
 url=local or base+'/plan-my-party/'+('?service=balloon-twisting' if reload else '')
 resp=p.goto(url)
 f=p.locator('[data-planner][data-mounted]')
 f.wait_for()
 def ctrl(name):return f.locator('[name="'+name+'"]')
 def choose(k,v):f.locator('[name="'+k+'"][value="'+v+'"]').check()
 def go():f.locator('[data-next]').click()
 def phase(i):
  assert f.locator('[data-panel="'+str(i)+'"]').is_visible(),(i,f.locator('[data-error]').inner_text()[:46])
 def safe():
  p.wait_for_timeout(300)
  assert not errors,errors
  assert not p.evaluate('window.csp')
  assert p.evaluate('document.documentElement.scrollWidth<=innerWidth+1')
  assert p.url==url
  if not blocked:
   raw=p.evaluate("JSON.stringify([sessionStorage,localStorage])")
   assert not re.search('HiddenRoad|HiddenPerson|@example|TestCity|93500|SecretVenue|SecretNote|5551234',raw,re.I)
  return p.evaluate('window.cls')
 def loc():
  if full:
   choose('locationMode','full_address')
   ctrl('street').fill('HiddenRoad')
  ctrl('city').fill('TestCity');ctrl('zip').fill('93500')
  ctrl('venueName').fill('SecretVenue')
 phase(1)
 scores=[safe()]
 ctrl('eventType').select_option('birthday-party')
 if reload:f.locator('[value=balloon-twisting]').uncheck()
 for s in services.split(','):choose('services',s)
 go();phase(2)
 ctrl('eventDate').fill(date_str)
 if time:
  start,end=ctrl('startTime'),ctrl('endTime')
  assert start.input_value()==end.input_value()==''
  end.select_option(time)
  start.select_option('15:00')
  assert end.input_value()==time
  assert f.evaluate("""form=>{const d=new FormData(form);
    return [d.getAll('startTime'),d.getAll('endTime')]}""")==[['15:00'],[time]]
  if run=='short':
   start.select_option('16:30');go();phase(2)
   assert 'later' in f.locator('[data-error]').inner_text()
   assert end.input_value()==time
   start.select_option('15:00')
   ctrl('timeUnsure').check()
   assert start.is_disabled() and end.is_disabled()
   ctrl('timeUnsure').uncheck()
   assert start.input_value()=='15:00' and end.input_value()==time
 else:ctrl('timeUnsure').check()
 loc()
 if full:
  ctrl('street').fill('');go();phase(2);ctrl('street').fill('HiddenRoad')
 ctrl('zip').fill('9123');go();phase(2)
 ctrl('zip').fill('93500')
 go();phase(3)
 if run=='approx':choose('countMode','approximate')
 if n:ctrl('children').fill(str(n))
 else:choose('countMode','unsure')
 automatic(f)
 go();phase(4)
 def expect():
  txt=f.locator('[data-options]').inner_text()
  assert '$' not in txt and 'hold' not in txt.lower()
  if expected is None:assert ctrl('coverageChoice').count()==1 and ctrl('coverageChoice').input_value()=='manual'
  else:
   assert str(expected)+' artist' in txt,txt[:130]
   assert ('One artist ·' in txt)==(expected>1)
   assert 'per station' not in txt
   if expected==1:
    assert ctrl('coverageChoice').count()==1 and ctrl('coverageChoice').is_checked()
    assert 'One artist can cover your group' in txt
    assert not f.locator('[value=flexible],[value=limited]').count()
   else:
    assert 'Recommended' in txt
    assert not f.locator('[name=coverageChoice]:checked').count()
   if time=='16:00':
    assert '1 hr requested.' in f.locator('[data-request]').inner_text()
    assert 'minimum' not in f.locator('[data-request]').inner_text()
    assert ('4:30 PM' in txt)==(expected>1)
   if expected==3 and n==40:assert '5:30 PM' in txt
 expect()
 if run=='two':
  go();phase(4)
  assert f.locator('[data-error]').inner_text().strip()=='Please select one or more options for your quote.'
  assert ctrl('coverageChoice').first.evaluate('(c)=>c===document.activeElement')
 if reload:
  p.reload();f.wait_for();phase(4);expect();scores.append(safe())
  assert not f.locator('[value=balloon-twisting]').is_checked()
  automatic(f)
 if expected:choose('coverageChoice','recommended')
 go();phase(5)
 if reload:
  p.reload();f.wait_for();phase(5);scores.append(safe())
  assert ctrl('street').input_value()=='' and ctrl('city').input_value()==''
  automatic(f)
  loc()
 if run=='two':
  f.locator('[data-edit="3"]').click();ctrl('children').fill('36');go();phase(4)
  assert f.locator('[name=coverageChoice]:checked').count()==0
  choose('coverageChoice','limited');go();phase(5)
 assert not re.search(r'\$|20%|availability hold',f.inner_text(),re.I)
 assert f.locator('[data-challenge]').evaluate("""el=>{
  const range=document.createRange();
  range.selectNodeContents(el);
  return !!el.textContent && el.clientHeight<=range.getBoundingClientRect().height+10;
 }""")
 ctrl('firstName').fill('HiddenPerson');ctrl('lastName').fill('Synthetic')
 ctrl('email').fill('local@example.test');ctrl('specialRequests').fill('SecretNote')
 ctrl('consent').check()
 safe()
 f.locator('[data-send]').click()
 f.locator('[data-success]').wait_for()
 assert 'No request was sent' in f.locator('[data-success]').inner_text()
 check_receipt(f)
 safe()
 c.close()
 print('PASS',run,'CLS',scores,flush=True)
 assert max(scores)==0
def quick(b):
 c=b.new_context(viewport={'width':390,'height':844},is_mobile=True,has_touch=True)
 c.set_default_timeout(4000)
 errors=[]
 def handle(r):
  if r.request.method=='GET' and r.request.url.startswith(base+'/'):return r.continue_()
  errors.append('egress');r.abort()
 c.route('**/*',handle)
 p=c.new_page();p.add_init_script(clock)
 p.on('pageerror',lambda e:errors.append(e.name));p.on('console',lambda m:errors.append(m.type) if m.type=='error' else None)
 for path in ['contact','packages','hire-face-painter-los-angeles','pricing','kids-birthday-party-entertainment-los-angeles','corporate-event-face-painting-los-angeles','school-festival-face-painting-los-angeles','plan-my-party']:
  p.goto(base+'/'+path+'/')
  if path=='plan-my-party':p.locator('.v2-quick summary').click()
  f=p.locator('form[data-intake-v2][data-mounted]:not([data-planner])')
  def x(name):return f.locator('[name="'+name+'"]')
  f.locator('[name=services][value=face-painting]').check()
  balloons=f.locator('[name=services][value=balloon-twisting]')
  balloons.check()
  if path=='plan-my-party':automatic(f)
  else:
   assert not f.evaluate("f=>f.hasAttribute('data-auto-coverage')")
   choose_mix(f,'yes','dedicated_stations')
  if path=='contact':
   f.locator('[value=general]').check()
   assert x('zip').is_hidden()
   assert f.locator('[data-mix] input:enabled').count()==0
   x('specialRequests').fill('Synthetic question')
  else:
   x('eventType').select_option('birthday-party')
   x('eventDate').fill(date_str);x('startTime').select_option('15:00');x('endTime').select_option('17:00')
   x('city').fill('TestCity');x('children').fill('40')
   assert x('coverageChoice').count()==0
   x('zip').fill('93001')
   if path=='plan-my-party':
    automatic(f)
    assert '3 artists' in f.locator('[data-options]').inner_text()
    assert not f.locator('[name=coverageChoice]:checked').count()
    x('children').fill('8')
    assert x('coverageChoice').count()==1 and x('coverageChoice').is_checked()
    x('children').fill('40')
    assert not f.locator('[name=coverageChoice]:checked').count()
    # A single tap must reach the same card, even if the count blurs mid-tap.
    for field,value,option in [('children','41','recommended'),('city','NewCity','limited')]:
     x(field).fill(value)
     target=f.locator('[name=coverageChoice][value='+option+']')
     node=target.element_handle()
     target.tap()
     assert node.evaluate('el=>el.isConnected && el.checked')
    x('venueName').fill('Updated Hall')
    assert f.locator('[name=coverageChoice]:checked').evaluate_all('els=>els.map(e=>e.value)')==['recommended','limited']
    x('coverageChoice').first.uncheck()
    assert f.locator('[name=coverageChoice]:checked').input_value()=='limited'
    x('children').fill('40')
    assert not f.locator('[name=coverageChoice]:checked').count()
   else:
    assert '2 per station' in f.locator('[data-options]').inner_text()
    f.locator('[name=allServices][value=unsure]').check()
    check_mix(f,'unsure')
    assert x('coverageChoice').input_value()=='manual'
    f.locator('[name=allServices][value=no]').check()
    assert f.locator('[data-staffing]').is_hidden()
    check_mix(f,'no')
    assert x('coverageChoice').input_value()=='manual'
    f.locator('[name=allServices][value=yes]').check()
    check_mix(f,'yes')
    assert not f.locator('[name=coverageChoice]:checked').count()
    balloons.uncheck()
    assert f.locator('[data-mix]').is_hidden()
    check_mix(f,'yes')
    balloons.check()
    assert x('coverageChoice').count()==0
    choose_mix(f,'yes')
   f.locator('[value=limited]').check()
  x('firstName').fill('Synthetic');x('lastName').fill('Fixture');x('email').fill('local@example.test')
  x('consent').check()
  f.locator('[data-send]').click();f.locator('[data-success]').wait_for()
  check_receipt(f)
  assert not errors and not p.evaluate('window.csp') and not urlsplit(p.url).query
 print('PASS 8 quick forms, general without event fields and 7 quotes, zero egress')
 c.close()
with sync_playwright() as pw:
 b=pw.chromium.launch()
 one='face-painting'; two=one+',balloon-twisting';gems=one+',face-gems'
 test(b,False,'one',one,40,2)
 test(b,True,'two',two,40,3)
 test(b,True,'three',two+',glitter-tattoos',40,4,blocked=True)
 test(b,True,'short',gems,10,1,time='16:00')
 test(b,True,'approx',gems,18,1,time='16:30',full=True)
 test(b,True,'large',two,257,None)
 test(b,True,'unknown',one,None,None,time=None)
 test(b,True,'two-at-capacity',two,8,1,time='16:00')
 test(b,True,'over-capacity',one,30,3,time='16:00')
 test(b,True,'two-over-capacity',two,30,4,time='16:00')
 test(b,True,'combined-reload',one+',glitter-tattoos',40,3,reload=True)
 for i in range(3):test(b,True,'gallery'+str(i),gems,12,1,reload=True,full=True)
 quick(b)
 if offline:test(b,True,'offline',two,40,3,local=offline)
 b.close()
