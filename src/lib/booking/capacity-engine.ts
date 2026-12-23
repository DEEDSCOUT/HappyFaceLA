import type { CapacityInput, CapacityResult } from './types.ts';

// Arrival is before service and cleanup follows it. Neither reduces booked time.
export const SETUP_LEAD_MINUTES = 15;

export const SHORT_WINDOWS = [90, 120, 150, 180, 210, 240, 270] as const;
export const LONG_WINDOWS = [300, 330, 360, 390, 420, 450, 480] as const;
const SERVICE_WINDOWS = [...SHORT_WINDOWS, ...LONG_WINDOWS] as const;
export type ServiceWindow = typeof SERVICE_WINDOWS[number];

export function isServiceWindow(minutes: unknown): minutes is ServiceWindow {
  return SERVICE_WINDOWS.some(value => value === minutes);
}

// The painting rates do not describe a second full service or an undecided mix.
export function supportsPaintingCapacity(services: readonly string[]): boolean {
  return services.includes('face-painting') &&
    services.every(service => service === 'face-painting' || service === 'face-gems');
}

// These rates include normal transitions. Standard painting with face gems
// takes the same five minutes as standard painting alone.
export const MINUTES_PER_CHILD: Record<string, number> = {
  'quick-cheek-arm': 3,
  'fast-event-menu': 3,
  'standard-party': 5,
  'not-sure': 5,
  'full-face': 6,
};

// Midpoints used when kidsCountBucket is used without an exact count
export const BUCKET_MIDPOINTS: Record<string, number> = {
  '1-10': 8,
  '11-18': 15,
  '19-25': 22,
  '26-40': 33,
  '40-plus': 50,
};

export function getMinutesPerChild(designStyle: string): number {
  return MINUTES_PER_CHILD[designStyle] ?? 5;
}

export function calculateCapacity(input: CapacityInput): CapacityResult {
  const { kidsCount, designStyle, bookedDurationMinutes } = input;
  const mpc = getMinutesPerChild(designStyle);
  const serviceWindowMinutes = Number.isFinite(bookedDurationMinutes)
    ? Math.max(0, bookedDurationMinutes)
    : 0;
  const usableMinutesPerArtist = serviceWindowMinutes;
  // Two artists cannot combine leftover partial minutes to finish another child.
  const childrenPerArtist = Math.floor(usableMinutesPerArtist / mpc);
  const requiredArtistMinutes = kidsCount * mpc;
  const requiredArtistCount =
    childrenPerArtist > 0
      ? Math.ceil(kidsCount / childrenPerArtist)
      : 99;
  return {
    requiredArtistMinutes,
    usableMinutesPerArtist,
    serviceWindowMinutes,
    requiredArtistCount,
    kidsCount,
    durationMinutes: bookedDurationMinutes,
  };
}

// Resolve actual kids count from bucket + optional exact number
export function resolveKidsCount(
  bucket: string | null,
  actual: number | null | undefined,
): number | null {
  if (typeof actual === 'number' && Number.isInteger(actual) && actual > 0) return actual;
  return bucket && Object.hasOwn(BUCKET_MIDPOINTS, bucket) ? BUCKET_MIDPOINTS[bucket] : null;
}
