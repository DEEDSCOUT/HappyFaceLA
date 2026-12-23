import { calculateCapacity, isServiceWindow, supportsPaintingCapacity } from '../booking/capacity-engine.ts';
import type {
  WizardAnswers,
  WizardRecommendation,
  KidsCountBucket,
  DesignStyle,
  DurationOption,
} from './types.ts';
import { CAPACITY_GUIDANCE, SPEED_GUIDANCE, KIDS_LABELS, DESIGN_LABELS } from './capacity-guidance.ts';

// Duration recommendation matrix: kidsCountBucket × designStyle → minutes or 'custom'
// null inputs handled separately before lookup
const DURATION_MATRIX: Record<KidsCountBucket, Record<DesignStyle, DurationOption>> = {
  '1-10': {
    'quick-cheek-arm': 90,
    'standard-party':  90,
    'full-face':       90,
    'fast-event-menu': 90,
    'not-sure':        90,
  },
  '11-18': {
    'quick-cheek-arm': 90,
    'standard-party':  90,
    'full-face':       120,
    'fast-event-menu': 90,
    'not-sure':        90,
  },
  '19-25': {
    'quick-cheek-arm': 90,
    'standard-party':  120,
    'full-face':       120,
    'fast-event-menu': 90,
    'not-sure':        120,
  },
  '26-40': {
    'quick-cheek-arm': 120,
    'standard-party':  120,
    'full-face':       'custom',
    'fast-event-menu': 120,
    'not-sure':        120,
  },
  '40-plus': {
    'quick-cheek-arm': 'custom',
    'standard-party':  'custom',
    'full-face':       'custom',
    'fast-event-menu': 'custom',
    'not-sure':        'custom',
  },
  'not-sure': {
    'quick-cheek-arm': null,
    'standard-party':  null,
    'full-face':       null,
    'fast-event-menu': null,
    'not-sure':        null,
  },
};

export function formatDurationLabel(duration: DurationOption): string {
  if (duration === 60) return '1 hour';
  if (isServiceWindow(duration)) return `${duration / 60} hours`;
  if (duration === 'over-8') return 'More than 8 hours';
  if (duration === 'undecided') return 'Help me choose a duration';
  if (duration === 'custom') return 'Custom plan';
  return 'Not selected';
}

export function getRecommendedDuration(
  kidsCount: KidsCountBucket | null,
  designStyle: DesignStyle | null,
  actual?: number | null,
  services?: readonly string[],
): DurationOption {
  if (!designStyle || (services && !supportsPaintingCapacity(services))) return null;
  const count = typeof actual === 'number' && Number.isInteger(actual) && actual > 0 ? actual : null;
  const bucket = count ? bucketFromCount(count) : kidsCount;
  if (!bucket) return null;
  const suggested = DURATION_MATRIX[bucket][designStyle];
  // Keep longer or custom group options when the minimum window would need extra staffing.
  if (suggested !== 120 || !count) return suggested;
  const minimum = calculateCapacity({ kidsCount: count, designStyle, bookedDurationMinutes: 90 });
  return minimum.requiredArtistCount === 1 ? 90 : suggested;
}

// Map an exact/estimated child count to the matching range bucket. Mirrors the
// range cards so an entered count drives the same recommendation as its range.
export function bucketFromCount(count: number): KidsCountBucket {
  if (count <= 10) return '1-10';
  if (count <= 18) return '11-18';
  if (count <= 25) return '19-25';
  if (count <= 40) return '26-40';
  return '40-plus';
}

// Effective bucket used for recommendation logic: when a valid exact/estimated
// child count is entered it drives the recommendation (mapped to its range);
// otherwise the selected range bucket is used. Backward compatible — answers
// without an exact count resolve to the selected bucket unchanged.
export function effectiveKidsBucket(answers: WizardAnswers): KidsCountBucket | null {
  const actual = answers.kidsCountActual;
  if (typeof actual === 'number' && Number.isInteger(actual) && actual > 0) {
    return bucketFromCount(actual);
  }
  return answers.kidsCountBucket;
}

export function isCustomQuotePath(answers: WizardAnswers): { isCustom: boolean; reason: string | null } {
  const { eventType, services, designStyle } = answers;
  // Use the effective bucket so an exact/estimated count (e.g. 45 entered under
  // a smaller selected range) routes to the correct custom-plan path.
  const kidsCountBucket = effectiveKidsBucket(answers);

  if (!kidsCountBucket || kidsCountBucket === 'not-sure') return { isCustom: true, reason: 'child-count-unknown' };
  if (answers.selectedDurationOption === 60) return { isCustom: true, reason: 'below-min-duration' };
  if (answers.selectedDurationOption === 'over-8' ||
      (typeof answers.selectedDurationOption === 'number' && answers.selectedDurationOption > 240)) {
    return { isCustom: true, reason: 'long-window' };
  }
  if (!isServiceWindow(answers.selectedDurationOption)) return { isCustom: true, reason: 'duration-unknown' };
  if (kidsCountBucket === '40-plus') {
    return { isCustom: true, reason: 'large-event' };
  }
  if (
    eventType === 'school-event' ||
    eventType === 'corporate-family-day' ||
    eventType === 'festival-community'
  ) {
    return { isCustom: true, reason: 'institutional-event' };
  }
  if (services.includes('combo')) {
    return { isCustom: true, reason: 'combo-service' };
  }
  if (!supportsPaintingCapacity(services)) {
    return { isCustom: true, reason: services.length > 1 ? 'multiple-services' : 'service-review' };
  }
  if (
    designStyle === 'full-face' &&
    kidsCountBucket === '26-40'
  ) {
    return { isCustom: true, reason: 'full-face-large-group' };
  }

  return { isCustom: false, reason: null };
}

export function getConflictWarning(
  selected: DurationOption,
  recommended: DurationOption,
  kidsLabel: string,
  selectedLabel: string,
  recommendedLabel: string,
): string | null {
  if (!selected || !recommended) return null;
  if (recommended === 'custom') return null; // custom is always sufficient
  if (typeof selected !== 'number' || typeof recommended !== 'number' || selected >= recommended) return null;
  return (
    `For ${kidsLabel}, ${selectedLabel} may feel rushed and lines may be tight. ` +
    `We recommend at least ${recommendedLabel} for a more comfortable pace. ` +
    `Capacity depends on design style, time window, and final staffing.`
  );
}

function buildCustomCopy(reason: string | null): string {
  if (reason === 'child-count-unknown') return 'You can confirm your guest count later.';
  if (reason === 'duration-unknown') return 'We’ll help you choose a service window for your event.';
  if (reason === 'long-window') return 'We’ll review the schedule for your longer event.';
  if (reason === 'combo-service' || reason === 'multiple-services') {
    return 'We’ll review timing and staffing for the combination of services you chose.';
  }
  return 'We’ll review your event details and prepare a custom quote.';
}

export function computeRecommendation(answers: WizardAnswers): WizardRecommendation {
  // Effective bucket lets an exact/estimated child count drive the duration,
  // custom-plan, and selling-copy logic; falls back to the selected range.
  const effBucket = effectiveKidsBucket(answers);
  const { isCustom, reason } = isCustomQuotePath(answers);
  const recommendedDuration = isServiceWindow(answers.selectedDurationOption) && answers.selectedDurationOption <= 240
    ? getRecommendedDuration(effBucket, answers.designStyle, answers.kidsCountActual, answers.services)
    : null;
  const recommendedLabel = formatDurationLabel(recommendedDuration);
  const selectedLabel = formatDurationLabel(answers.selectedDurationOption);
  const kidsLabel = answers.kidsCountActual
    ? `${answers.kidsCountActual} ${answers.kidsCountActual === 1 ? 'child' : 'children'}`
    : effBucket ? KIDS_LABELS[effBucket] : 'your group';

  const conflictWarning = isCustom
    ? null
    : getConflictWarning(
        answers.selectedDurationOption,
        recommendedDuration,
        kidsLabel,
        selectedLabel,
        recommendedLabel,
      );

  return {
    recommendedDuration,
    recommendedDurationLabel: recommendedLabel,
    branch: isCustom ? 'custom-quote' : 'fast-quote',
    sellingCopy: isCustom ? '' : 'We’ll review the timing and staffing for your custom quote.',
    conflictWarning,
    customQuoteTrigger: reason, // stored in state only — never rendered to customer UI
    customQuoteCopy: isCustom ? buildCustomCopy(reason) : null,
  };
}

// Re-export for convenience
export { CAPACITY_GUIDANCE, SPEED_GUIDANCE, KIDS_LABELS, DESIGN_LABELS };
