import { addMinutesToTime, isIsoDate, isRecord, isStartOrEndTime } from '../booking/availability-validation.ts';
import { CAPACITY_POLICY } from '../booking/capacity-policy.ts';

export interface EventWindow {
  eventDate: string;
  startTime: string;
  endTime: string;
  timeUnsure: boolean;
}

export function parseEventWindow(raw: unknown): EventWindow {
  if (!isRecord(raw)) throw new Error('Please enter an event date and time.');
  const { eventDate, timeUnsure } = raw;
  if (!isIsoDate(eventDate) || eventDate.startsWith('0000')) {
    throw new Error('Please enter a valid event date.');
  }
  if (typeof timeUnsure !== 'boolean') throw new Error('Enter a time or choose not sure.');
  const startTime = raw.startTime ?? '';
  const endTime = raw.endTime ?? '';
  if (!(timeUnsure && startTime === '') && !isStartOrEndTime(startTime)) {
    throw new Error('Enter a valid start time or choose not sure.');
  }
  if (!(timeUnsure && endTime === '') && !isStartOrEndTime(endTime)) {
    throw new Error('Enter a valid end time or choose not sure.');
  }
  if (startTime && endTime && endTime <= startTime) {
    throw new Error('The end time must be later on the same day. For overnight events, choose not sure and leave the end time blank.');
  }
  return { eventDate, startTime, endTime, timeUnsure };
}

function minutesSinceMidnight(time: string): number {
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
}

export function eventDuration(event: EventWindow, minimumBookingMinutes: 60 | 90 = CAPACITY_POLICY.minimumBookingMinutes) {
  if (event.timeUnsure) {
    return { requestedMinutes: null, bookingMinutes: null, reviewReason: 'time_unsure' };
  }
  const requestedMinutes = minutesSinceMidnight(event.endTime) - minutesSinceMidnight(event.startTime);
  if (requestedMinutes > CAPACITY_POLICY.maxMinutes) {
    return { requestedMinutes, bookingMinutes: null, reviewReason: 'over_eight_hours' };
  }
  const { bookingIncrementMinutes } = CAPACITY_POLICY;
  const bookingMinutes = Math.max(
    minimumBookingMinutes,
    Math.ceil(requestedMinutes / bookingIncrementMinutes) * bookingIncrementMinutes,
  );
  if (!addMinutesToTime(event.startTime, bookingMinutes)) {
    return { requestedMinutes, bookingMinutes: null, reviewReason: 'next_day' };
  }
  return { requestedMinutes, bookingMinutes, reviewReason: null };
}
