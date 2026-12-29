// Shared after trimming. The server also checks the original input for control characters.
export function validIntakeEmail(value: string) {
  return /^[^\s@<>,;:"\\[\]]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(value);
}

export function validIntakePhone(value: string) {
  return /^\+?[\d(). -]+$/.test(value) && /^\d{7,15}$/.test(value.replace(/\D/g, ''));
}
