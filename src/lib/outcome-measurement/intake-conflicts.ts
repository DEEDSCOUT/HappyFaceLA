import { sanitizeSubmissionAttribution, type SubmissionAttribution } from './submission-attribution.ts';

const CLICK_KEYS = new Set(['gclid', 'gbraid', 'wbraid']);
const CHANNEL_KEYS = new Set(['utm_source', 'utm_medium', 'utm_source_platform']);
const PLATFORM_SIGNAL = /^(?:(?:utm)?sourceplatform|utmplatform)\d*$/;
// Standalone "braid" and "clid" match legitimate hair styles and "euclid".
const CLICK_SIGNAL = /^(?:gclid|gbraid|wbraid|dclid|fbclid|ttclid|twclid|rdtclid|msclkid|yclid|googleclid|aclid|sccid|epik|lifatid|fbc|rdtcid|srsltid)\d*$/;
export const MAX_EVIDENCE_FIELDS = 512;

export type IntakeProtection = {
  conflict: boolean;
  redact: (value: string, publicChoices?: ReadonlySet<string>) => string;
};

// A customer can paste a tagged link even when optional measurement was
// refused, absent or unreadable. Preserve the message and other parameters.
export function redactClickAssignments(value: string): string {
  if (!/[=%]/.test(value)) return value;
  // Locate ASCII parameter boundaries after decoding, then remove only the
  // original span of each identifier. Never rewrite surrounding escapes.
  let text = value;
  let offsets = Array.from({ length: value.length + 1 }, (_, index) => index);
  for (let pass = 0; pass < 3 && text.includes('%'); pass++) {
    let decoded = '';
    const positions: number[] = [];
    for (let i = 0; i < text.length; i++) {
      positions.push(offsets[i]);
      const hex = text.slice(i + 1, i + 3);
      if (text[i] === '%' && /^[0-7][a-f0-9]$/i.test(hex)) {
        decoded += String.fromCharCode(Number.parseInt(hex, 16));
        i += 2;
      } else decoded += text[i];
    }
    if (text === decoded) break;
    positions.push(value.length);
    offsets = positions;
    text = decoded;
  }
  let start = 0;
  let result = '';
  for (const match of text.matchAll(/(?:^|[?&#;\s])([\p{L}\p{N}_.\[\]-]{2,256})[\s+]*=[\s+]*([a-z0-9._~-]+)/giu)) {
    const [whole, key, id] = match;
    const role = classify(childPath(ROOT, key, 0), new Set());
    if (role !== 'click' && !copyEvidence(id, role)) continue;
    const end = match.index + whole.length;
    result += value.slice(start, offsets[end - id.length]) + '[redacted]';
    start = offsets[end];
  }
  return result + value.slice(start);
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function pathParts(field: string) {
  let quarantined = field.length > 256;
  let name = field.normalize('NFKC');
  for (let pass = 0; pass < 2 && name.includes('%'); pass++) {
    try { name = decodeURIComponent(name).normalize('NFKC'); } catch { quarantined = true; break; }
  }
  if (/[%&;=?#\u0000-\u001f\u007f\ufffd\ud800-\udfff]/u.test(name)) quarantined = true;
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z])([A-Z][a-z])/g, '$1_$2')
    .toLowerCase().split(/[^a-z0-9]+/).filter(word => /[a-z]/.test(word));
  const parts = words.flatMap(word => {
    const joined = /^((?:first|latest|submit)?utm(?:sourceplatform|source|medium|platform))(.+)$/.exec(word);
    return joined && CLICK_SIGNAL.test(joined[2]) ? [joined[1], joined[2]] : [word];
  });
  return { parts, quarantined };
}

// Keep the original object boundaries. In a single composite source selector
// the value can be a channel label. A separate nested click key owns its own
// scalar, even inside a channel, through arrays or split across several keys.
type IdentifierRole = 'unknown' | 'mixed' | 'click';
type Path = { words: string[]; owners: number[]; quarantined: boolean; inherited?: IdentifierRole };
const ROOT: Path = { words: [], owners: [], quarantined: false };
const MAX_PATH_PARTS = 24;
function childPath(path: Path, field: string, depth: number): Path {
  const { parts, quarantined } = pathParts(field);
  const words = path.words.concat(parts);
  const owners = path.owners.concat(parts.map(() => depth));
  const overflow = words.length > MAX_PATH_PARTS || words.join('').length > 512;
  const next = { words, owners, inherited: path.inherited,
    quarantined: path.quarantined || quarantined || depth >= 16 || overflow };
  if (!overflow) return next;
  // A path beyond the admission budget can never grant attribution. Carry
  // forward any explicit click role and only enough suffix for split keys.
  const inherited = classify(next, new Set());
  return { quarantined: true, inherited, owners: owners.slice(-MAX_PATH_PARTS),
    words: words.slice(-MAX_PATH_PARTS).map(word => word.length > 256 ? '' : word) };
}

function classify(path: Path, conflicts: Set<string>): IdentifierRole | undefined {
  if (path.quarantined) for (const channel of CHANNEL_KEYS) conflicts.add(channel);
  const { words, owners } = path;
  let channelOwner = -1;
  let role = path.inherited;
  for (let start = 0; start < words.length; start++) {
    let name = '';
    let signal = '';
    // Even the longest supported selector split into individual letters
    // fits this window. A very long compound key stays linear in its size.
    for (let end = start; end < words.length && end < start + MAX_PATH_PARTS; end++) {
      name += words[end];
      const key = name.replace(/^(?:first|submit|latest)/, '');
      const explicit = /(?:clkid|clickid)\d*$/.exec(name);
      if (PLATFORM_SIGNAL.test(key)) signal = 'utm_source_platform';
      else if (/^utmsource\d*$/.test(key)) signal = 'utm_source';
      else if (/^utmmedium\d*$/.test(key)) signal = 'utm_medium';
      else if (CLICK_SIGNAL.test(key) || (explicit && explicit.index < words[start].length)) signal = 'click';
    }
    if (!signal) continue;
    conflicts.add(signal);
    if (signal !== 'click') channelOwner = owners[start];
    else if (owners[start] !== channelOwner) role = 'click';
    else if (role !== 'click') role = 'mixed';
  }
  return role ?? (path.quarantined ? 'unknown' : undefined);
}

// Compare the original spelling as well as each decoded and normalized
// spelling. Normalizing first can combine the last letter with a later mark.
function spellings(value: string) {
  const forms = new Set<string>();
  for (let pass = 0; pass <= 3; pass++) {
    forms.add(value);
    value = value.normalize('NFKC');
    forms.add(value);
    if (pass === 3 || !value.includes('%')) break;
    try { value = decodeURIComponent(value); } catch { break; }
  }
  return forms;
}

// An explicit click property owns its scalar, even when the identifier is
// entirely alphabetic. A compound channel selector can instead carry a
// human label. A capitalized abbreviation inside a place name is not proof.
function copyEvidence(value: string, role?: IdentifierRole, prefixes?: ReadonlySet<string>) {
  if (role !== 'click' && role !== 'mixed') return false;
  if (!/^[a-z0-9._~-]{8,256}$/i.test(value) || !/[a-z]/i.test(value)) return false;
  if (role === 'click') return true;
  if (/^[A-Z]?[a-z]+(?:[._~-][A-Z]?[a-z]+)*(?:[._~-]?\d{1,4})?$/.test(value)) return false;
  const label = value.replace(/[._~-]?(?:19|20)\d{2}$/, '');
  const prefix = /^[A-Z]{4,}[._~-](?=[A-Z][a-z])/.exec(label)?.[0];
  // Only an independently declared click can corroborate an ambiguous
  // prefix. A pasted assignment already has its own parameter boundary.
  if (prefix && (!prefixes || prefixes.has(prefix))) return true;
  return /\d/.test(label) || (label.match(/[a-z][A-Z]/g)?.length ?? 0) >= 4;
}

// Privacy-only fallback for a duplicate envelope or unread evidence. JSON
// has already been validated. Inspect string leaves with their property
// paths, including values JSON.parse overwrote. Never use this pass to
// restore consent, touches, click eligibility or any positive evidence.
function wireCopies(text: string, input: Record<string, unknown>, copies: Set<string>, prefixes: ReadonlySet<string>) {
  const targets = ['specialRequests', 'firstName', 'lastName', 'selectedPackage', 'street', 'city', 'state', 'venueName']
    .map(key => input[key]);
  const gallery = input.gallerySlugs ?? input.lookbook_inspirations;
  if (Array.isArray(gallery) && gallery.length <= 6) {
    for (const entry of gallery) targets.push(typeof entry === 'string' ? entry : record(entry).public_look_slug);
  }
  // Retain only actual matches in bounded display fields, never arbitrary
  // strings from the request or credentials.
  const display = targets.flatMap(target => typeof target === 'string' && target.length <= 2000
    ? [...spellings(target)].map(s => s.toLowerCase()) : []).join('\n');
  const parents: Path[] = [];
  let path = ROOT;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '{' || c === '[') parents.push(path);
    else if (c === '}' || c === ']') parents.pop();
    else if (c === ',') path = parents.at(-1) ?? ROOT;
    else if (c === '"') {
      const start = i;
      while (++i < text.length && text[i] !== '"') if (text[i] === '\\') i++;
      if (i >= text.length) break;
      let next = i + 1;
      while (/\s/.test(text[next])) next++;
      const key = text[next] === ':';
      if (!key && i - start > 4096) continue;
      const value: string = JSON.parse(text.slice(start, i + 1));
      if (key) {
        path = childPath(parents.at(-1) ?? ROOT, value, parents.length - 1);
      } else {
        for (const form of spellings(value)) {
          const id = form.trim();
          if (!id || id.length > 256 || !display.includes(id.toLowerCase())) continue;
          const role = classify(path, new Set());
          if (copyEvidence(id, role, prefixes)) copies.add(id.toLowerCase());
        }
      }
    }
  }
}

function inspect(input: Record<string, unknown>, cleaned: SubmissionAttribution, wire?: string) {
  const wave = record(input.wave4);
  const first = record(wave.first).params;
  const latest = record(wave.latest).params;
  const conflicts = new Set<string>();
  // Browser evidence is a one-way veto. It never supplies or restores an
  // identifier, consent grant or attribution field.
  if (wave.attributionConflict === true) conflicts.add('click');
  const identifiers = new Set<string>();
  const opaque = new Set<string>();
  const prefixes = new Set<string>();
  for (const params of [record(first), record(latest)]) {
    for (const key of CLICK_KEYS) {
      const id = params[key];
      if (typeof id !== 'string' || !copyEvidence(id, 'click')) continue;
      const prefix = /^[A-Z]{4,}[._~-]/.exec(id)?.[0];
      if (prefix) prefixes.add(prefix);
    }
  }
  const collect = (value: unknown, role: IdentifierRole) => {
    if (typeof value !== 'string' || !value || value.length > 4096) return;
    for (const spelling of spellings(value)) {
      const id = spelling.trim();
      if (!id || id.length > 256) continue;
      // A compound source-first selector can carry a real opaque marker or
      // ordinary channel text. Only the former can redact a campaign label.
      const token = copyEvidence(id, role, prefixes);
      if (role !== 'mixed' || token) identifiers.add(id.toLowerCase());
      if (token) opaque.add(id.toLowerCase());
    }
  };
  const pending: { node: object; path: Path; depth: number }[] = [
    { node: input, path: ROOT, depth: 0 },
  ];
  let remaining = MAX_EVIDENCE_FIELDS;
  let exhausted = false;
  scan: while (pending.length) {
    const { node, path, depth } = pending.pop()!;
    if (Array.isArray(node) && node.length > remaining) {
      exhausted = true;
      break;
    }
    let empty = true;
    for (const field in node) {
      if (!Object.hasOwn(node, field)) continue;
      empty = false;
      if (--remaining < 0) {
        exhausted = true;
        break scan;
      }
      const value: unknown = Reflect.get(node, field);
      if ((node === first || node === latest) && (CLICK_KEYS.has(field) || CHANNEL_KEYS.has(field))) {
        const clean = node === first ? cleaned.first : cleaned.latest;
        if (typeof value !== 'string' || !value.trim() || clean?.params[field] !== value) conflicts.add(field);
        if (typeof value === 'string') {
          if (CLICK_KEYS.has(field)) collect(value, 'click');
          continue;
        }
      }
      const next = childPath(path, field, depth);
      if (value && typeof value === 'object') pending.push({ node: value, path: next, depth: depth + 1 });
      else {
        const role = classify(next, conflicts);
        if (role) collect(value, role);
      }
    }
    if (empty) classify(path, conflicts);
  }
  if (wire && (exhausted || !input.wave4)) wireCopies(wire, input, opaque, prefixes);
  return { conflicts, exhausted, identifiers: [...identifiers], opaque: [...opaque] };
}

function invalidClicks({ first, latest }: SubmissionAttribution): boolean {
  for (const touch of [first, latest]) {
    if (!touch) continue;
    const { gclid, gbraid, wbraid, utm_source, utm_medium, utm_source_platform } = touch.params;
    if (!gclid && !gbraid && !wbraid) continue;
    if ((wbraid && (gclid || gbraid)) || (gclid && gclid === gbraid)) return true;
    if ([gclid, gbraid, wbraid].some(id => id && (id.length < 8 ||
        /^(?:redacted|google_marker|undefined|not_provided|placeholder|unknown)$/i.test(id)))) return true;
    if ((utm_source && !/^google$/i.test(utm_source)) ||
        (utm_medium && !/^(?:cpc|paid|paid_search|ppc|sem)$/i.test(utm_medium)) ||
        (utm_source_platform && !/^google(?:[ _-]?ads)?$/i.test(utm_source_platform))) return true;
  }
  // A distinct earlier visit is never merged into the submit touch.
  if (!first || !latest || first.at !== latest.at) return false;
  const paid = [...CLICK_KEYS].some(key => first.params[key] || latest.params[key]);
  return paid && ([...CLICK_KEYS].some(key => first.params[key] !== latest.params[key]) ||
    [...CHANNEL_KEYS].some(key => first.params[key]?.toLowerCase() !== latest.params[key]?.toLowerCase()));
}

function redactCopies(value: string, opaque: string[]) {
  if (!opaque.length) return value;
  // Preserve the surrounding message verbatim, including ordinary escaped
  // text. Decode only a matching token, never the entire customer message.
  return value.replace(/[\p{L}\p{M}\p{N}%._~-]+/gu, token => {
    for (const spelling of spellings(token)) {
      let text = spelling;
      for (const id of opaque) {
        let start = text.toLowerCase().indexOf(id);
        while (start >= 0) {
          text = text.slice(0, start) + '[redacted]' + text.slice(start + id.length);
          start = text.toLowerCase().indexOf(id, start + '[redacted]'.length);
        }
      }
      if (text !== spelling) return text;
    }
    return token;
  });
}

// The original form is the only source of conflict evidence. The sanitized
// snapshots are the only source of identifiers admitted to private storage.
export function protectIntake(input: Record<string, unknown>, envelope: object, wire?: string) {
  const wave4 = sanitizeSubmissionAttribution(envelope);
  const { conflicts, identifiers, opaque, exhausted } = inspect(input, wave4, wire);
  const redact = (text: string, publicChoices?: ReadonlySet<string>) =>
    redactCopies(text, publicChoices ? opaque.filter(id => !publicChoices.has(id)) : opaque);
  if (exhausted) {
    // An unread remainder can contradict every campaign field.
    return { wave4: { consent: wave4.consent, first: null, latest: null },
      discard: () => true, protection: { conflict: true, redact } };
  }
  const echoed = (raw: unknown) => {
    if (!identifiers.length || typeof raw !== 'string') return false;
    if (raw.length > 4096) return true;
    for (const spelling of spellings(raw)) {
      const label = spelling.toLowerCase();
      if (identifiers.some(id => label.includes(id))) return true;
    }
    return false;
  };
  for (const touch of [wave4.first, wave4.latest]) {
    for (const key of CHANNEL_KEYS) if (echoed(touch?.params[key])) conflicts.add(key);
  }
  const conflict = conflicts.size > 0 || invalidClicks(wave4);
  const discard = (field: string, raw: unknown) => conflicts.has(field) || echoed(raw) ||
    (conflict && (field.startsWith('gad_') || CLICK_KEYS.has(field)));
  for (const key of ['first', 'latest'] as const) {
    const params = wave4[key]?.params;
    if (!params) continue;
    for (const field of Object.keys(params)) {
      if (CLICK_KEYS.has(field) ? conflict : discard(field, params[field]) || echoed(field)) delete params[field];
    }
    if (!Object.keys(params).length) wave4[key] = null;
  }
  return { wave4, discard, protection: { conflict, redact } };
}
