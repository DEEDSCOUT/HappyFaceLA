"""Create a file-only walkthrough from the same compiled intake and browser code."""
import base64, hashlib, subprocess, re, json,sys
from pathlib import Path
from bs4 import BeautifulSoup

root=Path('dist')
doc=BeautifulSoup((root/'plan-my-party/index.html').read_text('utf8'),'html.parser')
assert doc.select_one('form[data-planner][data-demo]')
assert all(not f.get('data-sitekey') for f in doc.select('[data-challenge]'))
main=doc.select_one('main')
for node in main.select('script, a, img'):node.decompose()
css='\n'.join((root/link['href'].lstrip('/')).read_text('utf8') for link in doc.select('link[rel=stylesheet]'))
css+='\nbody{background:#f8fafc}main{padding-bottom:2rem!important}.offline-brand{text-align:center;font-weight:700;letter-spacing:.01em;padding:14px;color:#123250;background:white;border-bottom:1px solid #ffe2c7}'
code="""import {build} from 'esbuild';let r=await build({stdin:{contents:"import {mountIntake} from './src/components/intake/mount.ts';document.querySelectorAll('form[data-intake-v2]').forEach(mountIntake)",resolveDir:process.cwd()},bundle:true,write:false,format:'iife',minify:true});process.stdout.write(r.outputFiles[0].text)"""
script=subprocess.check_output(['node','--input-type=module','-e',code]).decode('utf8').replace('</script','<\\/script').replace('\r\n','\n')
assert 'PUBLIC_TURNSTILE_SITE_KEY' not in script
digest=base64.b64encode(hashlib.sha256(script.encode()).digest()).decode()
out=Path(sys.argv[1])
assert out.name=='Plan-My-Party-Phase2C.html'
out.parent.mkdir(parents=True, exist_ok=True)
html=f"""<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta http-equiv="Content-Security-Policy" content="default-src 'none';script-src 'sha256-{digest}';style-src 'unsafe-inline';img-src data:;form-action 'none';connect-src 'none';base-uri 'none'"><title>Happy Faces LA · Plan My Party · Offline preview</title><style>{css}</style></head><body><header class="offline-brand">Happy Faces LA · Offline walkthrough</header>{main}<script>{script}</script></body></html>"""
out.write_bytes(html.encode())
print('Standalone browser walkthrough',len(html.encode()),hashlib.sha256(out.read_bytes()).hexdigest())
