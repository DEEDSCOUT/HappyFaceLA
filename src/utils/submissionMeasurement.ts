// Capture before the first await. A new choice can authorize only a new
// action, even when a previous submit is still reserving a retry key.
export function measurementSnapshot(purpose?: 'interaction') {
  try {
    return window.hflaMeasure?.snapshot(purpose);
  } catch {
    return undefined;
  }
}

// Recheck at each optional use. Failure of the measurement layer must
// never change form delivery, feedback or receipt handling.
export function currentMeasurement(snapshot: unknown) {
  try {
    const measurement = window.hflaMeasure;
    return measurement?.currentSubmission(snapshot) ? measurement : undefined;
  } catch {
    return undefined;
  }
}
