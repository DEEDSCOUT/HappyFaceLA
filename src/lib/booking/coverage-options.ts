import { addMinutesToTime } from './availability-validation.ts';
import { CAPACITY_POLICY } from './capacity-policy.ts';
import { capacityAt, type StaffingPlan } from './capacity-v2.ts';

export interface CoverageOption {
  id: 'recommended' | 'limited' | 'flexible' | 'manual';
  artists: number | null;
  minutes: number | null;
  capacity: number | null;
  endTime: string | null;
}

export function coverageOptions(
  plan: StaffingPlan,
  startTime: string,
  endTime: string,
  requestedMinutes: number,
  bookingMinutes: number,
  minimumBookingMinutes: 60 | 90 = CAPACITY_POLICY.minimumBookingMinutes,
) {
  const options: CoverageOption[] = [];
  const current = capacityAt(plan, requestedMinutes);
  if (!current) return null;
  options.push({
    id: 'recommended', artists: current.artists, minutes: requestedMinutes,
    capacity: current.capacity, endTime,
  });
  if (!plan.dedicated && current.artists > 1) {
    options.push({
      id: 'limited', artists: 1, minutes: requestedMinutes,
      capacity: current.childrenPerArtist, endTime,
    });
  }

  // Only the explicitly selected alternative may use a longer service window.
  // Show the minimum even when the original request already fits one artist.
  const { bookingIncrementMinutes, maxMinutes } = CAPACITY_POLICY;
  const first = bookingMinutes > requestedMinutes ? bookingMinutes : bookingMinutes + bookingIncrementMinutes;
  for (let minutes = first; minutes <= maxMinutes; minutes += bookingIncrementMinutes) {
    const proposedEnd = addMinutesToTime(startTime, minutes);
    if (!proposedEnd) break;
    const proposed = capacityAt(plan, minutes);
    if (!proposed) continue;
    if (requestedMinutes >= minimumBookingMinutes && proposed.artists >= current.artists) continue;
    options.push({
      id: 'flexible', artists: proposed.artists, minutes,
      capacity: proposed.capacity, endTime: proposedEnd,
    });
    break;
  }
  return { childrenPerArtist: current.childrenPerArtist, options };
}
