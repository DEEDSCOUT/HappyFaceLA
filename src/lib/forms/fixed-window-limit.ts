const WINDOW_MS = 60_000;
const MAX_ENTRIES = 4_096;

// Best effort within one isolate. Each handler owns a separate set of windows.
export function createFixedWindowLimiter(limit: number) {
  const windows = new Map<string, { count: number; resetAt: number }>();

  function isRateLimited(ip: string): boolean {
    const now = Date.now();

    // Fixed duration and no reordering on hits put expired windows at the front.
    for (const [key, entry] of windows) {
      if (now <= entry.resetAt) break;
      windows.delete(key);
    }

    const current = windows.get(ip);
    if (current && now <= current.resetAt) {
      if (current.count >= limit) return true;
      current.count++;
      return false;
    }

    // A clock adjustment can leave an expired window behind an active one.
    if (current) windows.delete(ip);
    if (windows.size >= MAX_ENTRIES) {
      const oldest = windows.keys().next();
      if (!oldest.done) windows.delete(oldest.value);
    }
    windows.set(ip, { count: 1, resetAt: now + WINDOW_MS });
    return false;
  }

  return { isRateLimited, get size() { return windows.size; } };
}
