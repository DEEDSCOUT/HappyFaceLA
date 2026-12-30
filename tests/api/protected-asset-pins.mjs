// Independent recovery floor for f033d3bf and 267869d2. Neither a manifest
// nor a new compiler output can remove a previously reviewed public file.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { recoveryPins } from './recovery-pins.mjs';

const more = {
  '/_astro/BaseLayout.DlcoZrme.css': 'cxHRQYebD14nEO1g3sQ6qEYFQafWoCVE+VdId9dLezo=',
  '/_astro/IntakeV2.astro_astro_type_script_index_0_lang.Cp0y_YCB.js': 'i63cnLcS5JVbpmJSPpIGbSaKmJ7n4bOxmUn8VEdAJN0=',
  '/_astro/IntakeV2.astro_astro_type_script_index_0_lang.DGupv_T2.js': 'FZ1QoDzHBqRmr1NRgtN3o6uhQZp8VDYbF/EfyA40f90=',
  '/_astro/IntakeV2.astro_astro_type_script_index_0_lang.ObloNNfd.js': 'd/bHai35QirzsenmWlBIN35X0O8LpIhjWW8fwRGrSZU=',
  '/_astro/IntakeV2.astro_astro_type_script_index_0_lang.pSJ3IEPq.js': 'EBuMmOcWzh388mtV8oZuqhL2nE93S80KgMLevPc6vYQ=',
  '/_astro/PlannerV2.Dm5T0z7j.css': '6s11lWSQ6qZIsOeoWNxEtoIdXOg/zlF4sHREBU6uIhI=',
  '/_astro/QuoteForm.astro_astro_type_script_index_0_lang.CCCmIMHm.js': 'SsYyEI5FVuxNbAldLqaLhq1PkM9hsabkPMmrafW864w=',
  '/_astro/QuoteForm.astro_astro_type_script_index_0_lang.DnoFKdGI.js': 'OBz+fD3wR60GfAZUEytjCntLKHgnVPZRKz2lzbHZIBs=',
  '/_astro/WizardShell.astro_astro_type_script_index_0_lang.ByQ1z6cO.js': '1EAW2Cl7tX9uHR2KvPgSqycjKMTGfYIo4a+8jsndqyM=',
  '/_astro/WizardShell.astro_astro_type_script_index_0_lang.CCBNMTK-.js': 'BXhKnCSVlTUudcuovb2p0QkzneSqhpbIwJ/mlYlLaRw=',
  '/_astro/WizardShell.astro_astro_type_script_index_0_lang.DCfYT8Xh.js': 'eaBTNnKeEXC1e78ARHEZqi4e92NjlpEmSrSp+cl7dlc=',
  '/_astro/hire-face-painter-los-angeles.astro_astro_type_script_index_0_lang.3ZmZ3y_1.js': '9Qm/JBNdHrKQH7ANohMEhJHID3DQ23gzaMDlH3r8a7c=',
  '/_astro/hire-face-painter-los-angeles.astro_astro_type_script_index_0_lang.BZ8iY4wE.js': 'BPUo5fKwbIGc7cCxlyiDH5uRHaZzyk23KUvtnMIWNdY=',
  '/_astro/packages.astro_astro_type_script_index_0_lang.BPWyEwaf.js': 'UXyFvycfgxO5iJ3i2NwMULi5AZQmyP4tMdi4ShMaMQs=',
  '/_astro/packages.astro_astro_type_script_index_0_lang.C3O9GJX8.js': 'l34k7evo+GI6ZTv27hbNNoKd61K6yovbz6MTUlH1zeE=',
  '/_astro/plannerFunnel.Bb5a0OiY.js': 'fYIh1C3/kJfrixDnzxpgyD83P9agcRk6mVOB/UAsUY0=',
  '/_astro/receipt.C0moyuKR.js': 'fs78i6XVEFR+YXUS1tQNB/FRh53pUuRvnjOWYHAs2NA=',
  '/_astro/receipt.DjW_w-zt.js': 'Bpe6F+H9ytrANzHome5lJ608EO1yE3Zbm93Zeh0fg6c=',
};

const fixed = { ...recoveryPins };
assert.equal(Object.keys(fixed).length, 37);
assert.equal(Object.keys(more).length, 18);
for (const [path, value] of Object.entries(more)) {
  assert(!Object.hasOwn(fixed, path));
  const raw = Buffer.from(value, 'base64');
  assert.equal(raw.length, 32);
  assert.equal(raw.toString('base64'), value);
  fixed[path] = raw.toString('hex');
}
export const protectedAssets = Object.freeze(fixed);
const keys = Object.keys(fixed).sort();
assert.equal(keys.length, 55);
const ledger = keys.map(path => fixed[path] + '  ' + path.slice(1) + '\n').join('');
assert.equal(createHash('sha256').update(ledger).digest('base64'), '1ZFkPSqXgYipIFDi/R+ktQLwPN7g2XYAurJ5QOAQck0=');
