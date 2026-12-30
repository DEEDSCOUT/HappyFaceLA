// Require this entry point for both protected deployment candidates.
// Importing the full paired contract keeps every existing packaging test.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {join} from 'node:path';
import {apiProfile,hosts,files,verifyMiddlewarePair} from './guarded-pages.test.mjs';

test('the only acceptable addition to the original API inventory is _middleware.ts',()=>{
  const base=files(join(hosts.current.root,'functions','api')).filter(path=>path!=='_middleware.ts');
  apiProfile(base,false);
  const protectedFiles=[...base,'_middleware.ts'].sort();
  apiProfile(protectedFiles,true);
  assert.throws(()=>apiProfile(base,true));
  assert.throws(()=>apiProfile(protectedFiles,false));
  for(const invalid of [
    [...base,'nested/_middleware.ts'],
    [...base,'_middleware.js'],
    [...base,'_Middleware.ts'],
    [...protectedFiles,'_middleware.ts'],
    [...protectedFiles,'another.ts'],
    [...protectedFiles.filter(path=>path!=='quote-request.ts'),'replacement.ts'],
  ])assert.throws(()=>apiProfile(invalid.sort(),true));
});

for(const [name,host] of Object.entries(hosts)) {
  test(name+' protected deployment requires all 13 existing API paths and the capture middleware',()=>{
    apiProfile(files(join(host.root,'functions','api')),true);
  });
}

test('the reviewed capture middleware is present, tracked and byte-identical on both targets',()=>{
  verifyMiddlewarePair();
});
