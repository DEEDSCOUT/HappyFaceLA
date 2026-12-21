export function trackEvent(name: string, _params: Record<string, unknown> = {}) {
    if (typeof window !== "undefined") window.hflaMeasure?.event(name);
}
