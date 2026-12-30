import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const baseline='e677864b0fbe10904778dcce5ed0bfd74f5b031a';
for (const file of ['scripts/compile-csp.mjs','public/_headers']) {
  test('unchanged production policy input '+file,()=>{
    const source=execFileSync('git',['show',baseline+':'+file]);
    assert(readFileSync(file).equals(source),'release must retain the original '+file);
  });
}
