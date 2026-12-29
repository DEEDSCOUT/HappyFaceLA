import { isRecord } from '../booking/availability-validation.ts';

export interface EventLocation {
  locationMode: 'full_address' | 'zip_only';
  street: string;
  city: string;
  state: string;
  zip: string;
  venueName: string;
}

function line(value: unknown, label: string, max: number, required = true): string {
  if (!required && value == null) return '';
  if (typeof value !== 'string' || (required && !value.trim())) {
    throw new Error(`Please enter your event ${label}.`);
  }
  if (value.length > max || /[<>\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`Please enter the ${label} on one line, up to ${max} characters.`);
  }
  return value.trim();
}

export function parseEventLocation(raw: unknown): EventLocation {
  if (!isRecord(raw)) throw new Error('Please enter the event location.');
  const { locationMode, zip } = raw;
  if (locationMode !== 'zip_only' && locationMode !== 'full_address') {
    throw new Error('Choose a full address or city and ZIP code.');
  }
  if (typeof zip !== 'string' || !/^\d{5}$/.test(zip) || zip === '00000') {
    throw new Error('Enter a ZIP code with five digits.');
  }
  const full = locationMode === 'full_address';
  return {
    locationMode,
    city: line(raw.city, 'city', 100),
    zip,
    // A switch to ZIP only must discard any previously typed street address.
    street: full ? line(raw.street, 'street address', 200) : '',
    state: full ? line(raw.state, 'state', 50) : '',
    venueName: line(raw.venueName, 'venue name', 200, false),
  };
}

// A broad Southern California routing hint only. Never refuse an inquiry or
// infer a travel charge, service guarantee or distance from a ZIP code.
export function needsTravelReview(location: EventLocation): boolean {
  if (location.state && !/^(ca|california)$/i.test(location.state)) return true;
  return !/^(?:90[0-8]|91\d|92[0-8]|93[0145])/.test(location.zip);
}
