import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as checks from '../../scripts/verify-release-checks.mjs';

const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
const entries = Object.entries(lock.packages).filter(([path]) => path);
const expected = entries.map(([path, pkg]) => path.split('node_modules/').at(-1) + '@' + pkg.version);
const listed = [...new Set(expected)].sort();

test('account for every installed path and every unique package version in the OSV request', () => {
  assert.deepEqual(checks.publicPackages(lock).sort(), listed);
  assert(entries.some(([,p]) => p.inBundle));
  const actual = listed.map(value => {
    const at = value.lastIndexOf('@');
    return { package: { name: value.slice(0, at), version: value.slice(at + 1), ecosystem: 'npm' } };
  });
  const report = { results:[{ source:{ type:'lockfile' }, packages:actual }] };
  const audit = () => checks.checkOsv(report, checks.publicPackages(lock));
  audit();
  const omitted = actual.splice(actual.findIndex(x => x.package.name === '@emnapi/core'), 1)[0];
  assert.throws(audit);
  actual.push(omitted, omitted);
  assert.throws(audit);
});

test('a bundle needs a direct, verified public owner and every occurrence must be valid', () => {
  const child = entries.find(([,p]) => p.inBundle)[0];
  const name = child.split('node_modules/').at(-1);
  const owner = child.slice(0, child.lastIndexOf('/node_modules/'));
  const duplicate = entries[expected.findIndex((key, i) => expected.indexOf(key) !== i && !entries[i][1].inBundle)][0];
  assert.equal(typeof checks.publicPackages, 'function');
  for (const edit of [
    p => { delete p[owner]; },
    p => { p[owner].resolved = 'https://mirror.example.invalid/foo'; },
    p => { p[owner].integrity = 'unverified'; },
    p => { p[owner].bundleDependencies = p[owner].bundleDependencies.filter(n => n !== name); },
    p => { delete p[owner].dependencies[name]; },
    p => { delete p[child].inBundle; },
    p => { p[child].resolved = 'file:local'; },
    p => { p[child].link = true; },
    p => { p[child].name = 'substitution'; },
    p => { delete p[child].version; },
    p => { p[duplicate].resolved = 'file:local'; },
    p => { p[duplicate].inBundle = true; },
    p => { delete p[duplicate].integrity; },
  ]) {
    const sample = structuredClone(lock);
    edit(sample.packages);
    assert.throws(() => checks.publicPackages(sample));
  }
});
