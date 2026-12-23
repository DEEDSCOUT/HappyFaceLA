// Standard service rates already include selection and chair changes. Artists
// set up before the requested window and break down after it.
export const CAPACITY_POLICY = {
  version: 'capacity-v2.0',
  minimumBookingMinutes: 90,
  bookingIncrementMinutes: 30,
  additionalBufferMinutes: 0,
  participationPercent: 100,
  setupInsideServiceWindow: false,
  breakdownInsideServiceWindow: false,
  maxMinutes: 8 * 60,
  maxChildren: 200,
  minutesPerChild: { 1: 5, 2: 7, 3: 9 } as Readonly<Record<number, number>>,
} as const;

export const SERVICE_CHOICES = [
  'face-painting', 'balloon-twisting', 'glitter-tattoos', 'face-gems', 'henna', 'not-sure',
] as const;

export function fullServiceCount(services: readonly string[]): number {
  const full = new Set(services);
  full.delete('not-sure');
  if (full.has('face-painting')) full.delete('face-gems');
  return full.size;
}
