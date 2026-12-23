import type { KidsCountBucket, DesignStyle } from './types.ts';

export const CAPACITY_GUIDANCE: Record<KidsCountBucket, string> = {
  '1-10':
    'For a smaller party, service starts at 90 minutes. Setup and cleanup happen outside that time.',
  '11-18':
    'An estimate is fine if you’re still waiting for RSVPs.',
  '19-25':
    'We’ll review your guest count and service window together, especially if you have a tight schedule.',
  '26-40':
    'For a larger group, a menu of quick designs can help keep the line moving.',
  '40-plus':
    'We’ll review the schedule and staffing for your group in your custom quote.',
  'not-sure':
    'You can confirm the number of children later. We’ll wait to recommend staffing until you know.',
};

export const SPEED_GUIDANCE: Record<DesignStyle, string> = {
  'quick-cheek-arm':
    'Quick designs let us serve the most kids per hour — great for tight schedules or larger groups.',
  'standard-party':
    'Standard face painting takes about five minutes per child, including face gems and design selection.',
  'full-face':
    'Stunning results, but each design takes more time. Best for smaller groups or when your time window is generous.',
  'fast-event-menu':
    'A set menu of fan-favorite designs — great for events where the line needs to keep moving.',
  'not-sure':
    "We'll recommend the best style for your group size and party window.",
};

export const KIDS_LABELS: Record<KidsCountBucket, string> = {
  '1-10': '1–10 children',
  '11-18': '11–18 children',
  '19-25': '19–25 children',
  '26-40': '26–40 children',
  '40-plus': 'more than 40 children',
  'not-sure': 'your group',
};

export const DESIGN_LABELS: Record<DesignStyle, string> = {
  'quick-cheek-arm': 'quick cheek or arm designs',
  'standard-party': 'standard party designs',
  'full-face': 'wow or full-face designs',
  'fast-event-menu': 'fast event menu',
  'not-sure': 'recommended designs',
};
