// Validate the measurement audience on the final HTML before it is packaged.
// Policy generation remains owned by the original, unmodified policy compiler.
import { parse } from 'parse5';
import { policyForHtml as originalPolicy } from './compile-csp.mjs';
import { measurementBuild } from '../src/measurement/destination.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

function validate(html, expected) {
  let found = 0;
  function visit(element) {
    const mode = element.attrs?.find(attr => attr.name === 'data-cpf-mode')?.value;
    if (mode !== undefined) {
      if (mode === 'production' && expected !== 'production') {
        throw Error('Production measurement outside release build');
      }
      if (mode !== expected || element.tagName !== 'script' || ++found !== 1) {
        throw Error('Unexpected measurement bootstrap');
      }
    }
    element.childNodes?.forEach(visit);
    if (element.content) visit(element.content);
  }
  visit(parse(String(html)));
  return found;
}

export function checkDelivery(dir, paths, env) {
  const mode = measurementBuild(env).mode;
  let count = 0;
  for (const path of paths) count += validate(readFileSync(join(dir,path)), mode);
  if (paths.length !== 32 || count !== 31) throw Error('Incomplete measurement coverage');
}

// Expose the same check to the destination contract suite, then call the
// original compiler. Never adjust a directive or add a permitted origin.
export function policyForHtml(html, buildMode) {
  if (buildMode !== undefined) validate(html, buildMode);
  return originalPolicy(html);
}
