import { HIRE, LEAD_PAGES } from '../forms/payload.ts';
import { formPath } from './submission-attribution.ts';
import { MAX_EVIDENCE_FIELDS, protectIntake, redactClickAssignments, type IntakeProtection } from './intake-conflicts.ts';

// UTMs are optional. Click identifiers are opaque and have a separate contract.
const MARKETING_KEY = /^(?:first_|submit_)?(?:utm_(?:source|medium|campaign|term|content)|campaign_content|lead_source|campaign)$/;
const URL_KEY = /^(?:first_|submit_)?(?:landing_page|source_path|source_page|referrer)$/;
const REDACTED = '[redacted]';
export const MARKETING_FIELD_MAX_LENGTH = 256;
const PHONE_LIKE = /\p{Nd}(?:[^\p{L}\p{M}\p{N}%]*\p{Nd}){9}/u;
const PRIVATE_NUMBER = /(?:^|\D)(?:\d{3}-\d{2}-\d{4}|\d{1,3}(?:\.\d{1,3}){3})(?:\D|$)/;

// Content is an ad/creative code, never a free-text field. Accept known labels
// and short numeric or variant suffixes. Do not try to guess a person's name.
const CONTENT_LABELS = new Set([
  'ad', 'ads', 'adgroup', 'banner', 'brand', 'button', 'campaign', 'carousel', 'content',
  'control', 'copy', 'creative', 'cta', 'desktop', 'display', 'footer', 'group', 'headline',
  'hero', 'image', 'landing', 'link', 'logo', 'mobile', 'organic', 'paid', 'photo', 'promo',
  'quote', 'search', 'social', 'test', 'text', 'top', 'variant', 'video',
  'balloon', 'birthday', 'face', 'glitter', 'hfla', 'kids', 'la', 'painter', 'painting', 'party',
]);

function nameWords(value: unknown): string[] {
  return typeof value === 'string' ? value.normalize('NFKC').toLowerCase().match(/[\p{L}\p{M}]+/gu) ?? [] : [];
}

function submittedNames(input: Record<string, unknown>): Set<string> {
  const names = new Set<string>();
  for (const [first, last] of [[input.first_name, input.last_name], [input.firstName, input.lastName]]) {
    const given = nameWords(first);
    const family = nameWords(last);
    // Initials and two-letter names collide with ordinary labels like A, ad and LA.
    for (const part of [...given, ...family]) if (part.length >= 3) names.add(part);
    const full = given.join('') + family.join('');
    if (given.length && family.length && full.length >= 4) names.add(full);
  }
  return names;
}

function safeLabel(key: string, value: unknown, names: Set<string>): boolean {
  if (value == null || value === '') return true;
  if (typeof value !== 'string' || value.length > MARKETING_FIELD_MAX_LENGTH) return false;
  let decoded = value;
  try {
    // Check every admitted encoding layer, including double-escaped labels.
    for (let pass = 0; ; pass++) {
      decoded = decoded.normalize('NFKC');
      if (PHONE_LIKE.test(decoded) || PRIVATE_NUMBER.test(decoded)) return false;
      if (!decoded.includes('%')) break;
      if (pass === 2) return false;
      decoded = decodeURIComponent(decoded);
    }
  } catch {
    return false;
  }
  // Keep ordinary campaign punctuation and accented search terms. Never
  // admit controls, email syntax, arbitrary URLs or parameter assignments.
  if (!/^[\p{L}\p{M}\p{Nd} ._+,|/&:\[\]()-]+$/u.test(decoded) ||
      decoded.includes('://') || decoded.trim().toLowerCase() === REDACTED) return false;
  // Numeric prefixes and suffixes cannot conceal a submitted name.
  if (nameWords(decoded).some(word => names.has(word) || /^(?:(?:first|last|full)?name|phone|address|ssn|dob)$/.test(word))) return false;
  if (!key.endsWith('_content')) return true;
  const words = decoded.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  return /^[a-z0-9 ._+-]+$/i.test(decoded) && words.length > 0 && words.every(word =>
    /^[a-z]?\d*$/.test(word) || CONTENT_LABELS.has(word.replace(/\d+$/, '')));
}

// Run before parsing or truncating any of the three touches. The fixed browser
// marker prevents stale fallbacks and lets the server count a discard without
// receiving its value. Neither the marker nor the count goes into D1.
export function filterMarketingFields<T extends Record<string, unknown>>(input: T, browser = false) {
  const fields: Record<string, unknown> = { ...input };
  const names = submittedNames(input);
  let discarded = 0;
  for (const [key, value] of Object.entries(input)) {
    if (browser && URL_KEY.test(key) && typeof value === 'string') {
      fields[key] = value.split(/[?#]/, 1)[0];
    } else if (MARKETING_KEY.test(key) && !safeLabel(key, value, names)) {
      discarded++;
      if (browser) fields[key] = REDACTED;
      else delete fields[key];
    }
  }
  for (const prefix of ['', 'first_', 'submit_']) {
    const alias = prefix + 'campaign_content';
    if (!Object.hasOwn(fields, alias)) continue;
    const key = prefix + 'utm_content';
    if (!fields[key]) fields[key] = fields[alias];
    delete fields[alias];
  }
  return { fields: fields as T, discarded };
}

export function browserAttribution<T extends Record<string, unknown>>(input: T): T {
  return filterMarketingFields(input, true).fields;
}

// The browser and direct callers can supply nested touches. Filter their
// optional labels against the submitted names before canonicalization too.
// Raw top-level values never supply a fallback for either snapshot.
export function filterSubmissionMarketing<T extends Record<string, unknown>>(input: T, wire?: string, compatible = true) {
  const filtered = filterMarketingFields(input);
  const raw = input.wave4;
  const versioned = input.intakeVersion === '2';
  const wave = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  if (!compatible) {
    // A previous page could present an ambiguous click as clean. Inspect the
    // original solely to redact copies. Preserve the submitted preference and
    // operational form location without inferring any visit or landing page.
    const { protection } = protectIntake(input, {}, wire);
    const fields: Record<string, unknown> = filtered.fields;
    fields.wave4 = { consent: Reflect.get(wave ?? {}, 'consent'), first: null, latest: null, attributionConflict: true };
    if (!fields.sourcePage && !fields.source_page && fields.source_path) fields.source_page = formPath(fields.source_path);
    for (const key of Object.keys(fields)) {
      if (key !== 'source_page' && URL_KEY.test(key)) delete fields[key];
    }
    return { ...filtered, protection: { ...protection, conflict: true } };
  }
  if (!wave && !versioned) return { ...filtered, protection: undefined };
  const envelope: Record<string, unknown> = versioned
    ? { consent: Reflect.get(wave ?? {}, 'consent'), first: Reflect.get(wave ?? {}, 'first'), latest: Reflect.get(wave ?? {}, 'latest') }
    : { ...wave };
  const names = submittedNames(input);
  for (const key of ['first', 'latest']) {
    const snapshot = envelope[key];
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) continue;
    const params = Reflect.get(snapshot, 'params');
    if (!params || typeof params !== 'object' || Array.isArray(params)) continue;
    const labels: Record<string, unknown> = Object.create(null);
    // Never expand a whole untrusted parameter object before applying the
    // independent input budget in protectIntake.
    let remaining = MAX_EVIDENCE_FIELDS;
    for (const field in params) {
      if (!Object.hasOwn(params, field)) continue;
      if (versioned && --remaining < 0) break;
      const value: unknown = Reflect.get(params, field);
      if (field.startsWith('utm_') && !safeLabel(field, value, names)) {
        filtered.discarded++;
      } else {
        labels[field] = value;
      }
    }
    envelope[key] = { at: Reflect.get(snapshot, 'at'), params: labels };
  }
  if (!versioned) return { ...filtered, fields: { ...filtered.fields, wave4: envelope } as T, protection: undefined };
  const { wave4, discard, protection } = protectIntake(input, envelope, wire);
  const fields: Record<string, unknown> = filtered.fields;
  fields.wave4 = wave4;
  for (const key of Object.keys(fields)) {
    if (key === 'source_page') continue;
    const field = key.replace(/^(?:first_|submit_)/, '');
    if (!URL_KEY.test(key) && !MARKETING_KEY.test(key) && !/^(?:utm_|gad_|gclid$|gbraid$|wbraid$)/.test(field)) continue;
    if (!discard(field, fields[key])) continue;
    if (key === 'source_path' && !fields.source_page && !fields.sourcePage) {
      const page = formPath(fields[key]);
      if (page && (page === HIRE || LEAD_PAGES.has(page))) fields.source_page = page;
    }
    delete fields[key];
    filtered.discarded++;
  }
  return { ...filtered, protection };
}

// V2 applies its own copy protection after validating the selections. Old
// forms use these display fields instead. Keep the original request for
// identity comparisons and never transform contact or consent fields.
export function legacyDisplayFields<T extends Record<string, unknown>>(input: T, protection?: IntakeProtection): T {
  if (!protection) return input;
  const fields: Record<string, unknown> = { ...input };
  const display = (value: unknown) =>
    typeof value === 'string' ? protection.redact(redactClickAssignments(value)) : value;
  for (const key of [
    'first_name', 'last_name', 'event_city', 'event_address_or_cross_streets_optional', 'message',
    'budget_range', 'selected_package', 'organization_venue_name', 'package_interest', 'painting_window',
    'firstName', 'lastName', 'eventCity', 'venueName', 'specialRequests', 'customerBudget', 'budget',
    'quoteOutcome', 'wizardVersion', 'submittedAt',
  ]) {
    if (Object.hasOwn(fields, key)) fields[key] = display(fields[key]);
  }
  if (Array.isArray(fields.lookbook_inspirations)) {
    fields.lookbook_inspirations = fields.lookbook_inspirations.slice(0, 6).map(item =>
      item && typeof item === 'object' ? { ...item, public_look_slug: display(item.public_look_slug),
        public_look_title: display(item.public_look_title), category: display(item.category) } : item);
  }
  return fields as T;
}
