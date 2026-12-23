// Exercise the shipped implementation and its typed test suite together.
import { runValidation } from '../src/lib/wizard/__tests__/recommendation-engine.test.ts';

const { passed, failed, failures } = runValidation();
if (failed) {
  console.error('Wizard checks failed', failures);
  process.exitCode = 1;
} else {
  console.log(`PASS — All ${passed} validations passed.`);
}
