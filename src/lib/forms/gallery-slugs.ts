// Only selected public slugs identify a gallery choice. Older clients send
// lookbook records. Use the same precedence and order for display and retries.
export function publicSlugs(input: Record<string, unknown>): string[] {
  const looks = input.gallerySlugs ?? input.lookbook_inspirations ?? [];
  if (!Array.isArray(looks) || looks.length > 6) throw new Error('Invalid gallery selection');
  return [...new Set(looks.map(look => {
    const slug = typeof look === 'string' ? look : look?.public_look_slug;
    if (typeof slug !== 'string' || !/^[a-z0-9-]{1,120}$/.test(slug)) throw new Error('Invalid slug');
    return slug;
  }))];
}
