// Independent SHA-256 inventory of the 37-file two-host rehearsal. Keep the
// original 25 Pages assets, ten additional files from 1f67afd0 and both
// five-step adapter additions from 5f962084 even when the active hashes roll.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { pins } from '../../scripts/retained-bridge.mjs';

const extra = {
  '/_astro/BaseLayout.CptmjOby.css': '2OKi4PpJpQ933kb+bjezYKGfCbr/lP3hlOztSx+H92M=',
  '/_astro/IntakeV2.astro_astro_type_script_index_0_lang.9i3j1S-1.js': 'wsIWZGYe7WpiGOny2csbD6j2B3BaNAY9osWqtz9hkEk=',
  '/_astro/IntakeV2.astro_astro_type_script_index_0_lang.FhtAHyXk.js': 'J52vGqGg6tT5jfXUTzZo7T/jpMe7ck33XmUBh5I9qVQ=',
  '/_astro/PlannerV2.C-YKbvYq.css': 'VzZSQzLMVCW55Dkl05Sl6ULdJ7Qu8DVFCXuwbHNKrqU=',
  '/_astro/PlannerV2.UQmck3eE.css': 'RGgnMKTRGcUGU1oF0AtKOS62qbdV/9ONov8GKr92nak=',
  '/_astro/QuoteForm.astro_astro_type_script_index_0_lang.CrywSkpU.js': 'BAQvbG7rsdZiTg5H1SlPFIO+aFNHct4duD3cUFE4z7E=',
  '/_astro/WizardShell.astro_astro_type_script_index_0_lang.BrOqIQ5S.js': 'GvxRsxtu7nsFjojXkYVuezcAQxYDcfQd6xaeqe6DV30=',
  '/_astro/WizardShell.astro_astro_type_script_index_0_lang.CglJng4C.js': 'cz5W9+jnCAougVJSbG2GwxUmSJYmrgdLV28W/yXpaUM=',
  '/_astro/hire-face-painter-los-angeles.astro_astro_type_script_index_0_lang.Cz1OUONQ.js': 'kFpB8F4hYL/FDt4716TA5wcLg+rnF+ctRYi7/4zkBdk=',
  '/_astro/packages.astro_astro_type_script_index_0_lang.1pafsMOp.js': 'wOFpzo95CbS2OTr5lahxJCqOlD6cDeqBoZ/W3VmbeXU=',
  '/_astro/plannerFunnel.XuD-yXxZ.js': 'qPoLy7QztDnq0IVUMGCebtcgy9SB+v35bwJsAULo9gk=',
  '/_astro/receipt.wTQ-gIWA.js': '005XdIopL36/YDrNt+oxupXfOffqIi4FUih4lLhTB4g=',
};

export const recoveryPins = Object.freeze({
  ...pins.union,
  ...Object.fromEntries(Object.entries(extra).map(([path, hash]) => [path, Buffer.from(hash, 'base64').toString('hex')])),
});
const keys = Object.keys(recoveryPins).sort();
assert.equal(keys.length, 37);
const ledger = keys.map(path => recoveryPins[path] + '  ' + path.slice(1) + '\n').join('');
assert.equal(createHash('sha256').update(ledger).digest('base64'), '5mm2qmklyBKz5jpZI+hiL3auW8G/yZcQkv/AtUw4GS4=');
