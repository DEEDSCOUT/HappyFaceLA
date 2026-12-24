// Only the two inbound paths in _redirects survive the owner-approved retirement.
export const retiredPath = '/soccer-fan-face-painting-los-angeles';
export const retiredPromotion = /soccer|⚽|\bfifa\b|world[\s_-]*cup|fan[\s_-]*paint|match[\s_-]*day|watch[\s_-]*part(?:y|ies)|fan[\s_-]*zones?/i;

/** @param {string} text */
export function hasDirectServiceRedirects(text) {
  const rules = text.split(/\r?\n/).map(line => line.trim())
    .filter(line => line && !line.startsWith('#')).map(line => line.split(/\s+/));
  // Reject duplicates, chains, wildcard overrides and any other campaign reference.
  const sources = new Set([retiredPath, retiredPath + '/']);
  for (const [source, target, status, ...rest] of rules) {
    if (sources.delete(source)) {
      if (target !== '/services/' || status !== '301' || rest.length) return false;
    } else if (retiredPromotion.test(source + ' ' + target) ||
               /^\/services\/?$/.test(source) || /^\/(?:\*|:[^/]+)\/?$/.test(source)) {
      return false;
    }
  }
  return sources.size === 0;
}
