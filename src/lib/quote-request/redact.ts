const SENSITIVE_TOKEN_PATTERNS = [
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9_]+/gi,
  /\bwhsec_[A-Za-z0-9_]+/gi,
  /\bcs_(?:live|test)_[A-Za-z0-9_]+/gi,
  /\bpi_[A-Za-z0-9_]+/gi,
  /\bch_[A-Za-z0-9_]+/gi,
  /\bpm_[A-Za-z0-9_]+/gi,
  /\b(?:4[0-9]{12}(?:[0-9]{3})?|5[1-5][0-9]{14}|3[47][0-9]{13})\b/g,
];

export function redactSensitiveTokens(value: string): string {
  return SENSITIVE_TOKEN_PATTERNS.reduce(
    (current, pattern) => current.replace(pattern, '[redacted]'),
    value,
  );
}
