/** Tab-scoped retry record. No field values, contact details or global identifier. */
export function requestAttempt() {
  let previous: { digest: string; id: string } | undefined;
  const slot = "hfla_intake_retry_v1:" + (typeof location === "undefined" ? "" : location.pathname);
  try {
    const value = JSON.parse(sessionStorage.getItem(slot) || "null");
    if (value && /^[0-9a-f]{64}$/.test(value.digest) &&
        /^qrq_[0-9a-f-]{32,36}$/.test(value.id) &&
        value.until > Date.now() && value.until <= Date.now() + 86400000) {
      previous = { digest: value.digest, id: value.id };
    }
  } catch { /* Restricted storage retains only the in-page copy. */ }
  return {
    async key(payload: Record<string, unknown>) {
      const material = Object.entries(payload)
        .filter(([key]) => !/^(submittedAt|utm_.*|gclid|gbraid|wbraid|fbclid|msclkid|lead_source)$/.test(key))
        .sort(([a], [b]) => a.localeCompare(b));
      const encoded = new TextEncoder().encode(JSON.stringify(material));
      const hash = await crypto.subtle.digest("SHA-256", encoded);
      const digest = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("");
      if (previous?.digest !== digest) {
        const id = crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint8Array(16)),
          b => b.toString(16).padStart(2, "0")).join("");
        previous = { digest, id: "qrq_" + id };
        try {
          sessionStorage.setItem(slot, JSON.stringify({ ...previous, until: Date.now() + 86400000 }));
        } catch { /* The in-page key still covers repeated attempts. */ }
      }
      return previous.id;
    },
    complete() {
      previous = undefined;
      try { sessionStorage.removeItem(slot); } catch { /* Storage was unavailable. */ }
    },
  };
}

export const submitWithTimeout: typeof fetch = (url, init) =>
  fetch(url, { ...init, mode: "same-origin", redirect: "error", signal: AbortSignal.timeout(20000) });
