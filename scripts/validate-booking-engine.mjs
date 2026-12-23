// Run the shipped TypeScript engine directly rather than maintaining a second formula.
import { runValidation } from '../src/lib/booking/__tests__/booking-engine.test.ts';

const { passed, failed, failures } = runValidation();
if (failed) {
  console.error('Booking checks failed', failures);
  process.exitCode = 1;
} else {
  console.log(`PASS — All ${passed} validations passed.`);
}
