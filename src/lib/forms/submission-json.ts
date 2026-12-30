// Parse once at the existing intake boundary. JSON.parse keeps the last of
// duplicate properties, so its result alone cannot establish a unique touch
// or consent record. Preserve the ordinary booking and drop optional evidence.
export async function readSubmissionJson(request: Request) {
  const text = await request.text();
  const input: unknown = JSON.parse(text);
  if (input && typeof input === 'object' && 'wave4' in input && input.wave4 && hasDuplicateKeys(text, input)) {
    input.wave4 = null;
  }
  // A discarded envelope can still identify a copy in customer text. Keep
  // the wire spelling only until the request-local privacy pass has run.
  return { input, text };
}

// In valid JSON every colon outside a string is one object member. A duplicate
// (including a Unicode-escaped spelling) strictly reduces the retained count.
// Walk iteratively so nested optional input cannot exhaust the call stack.
function hasDuplicateKeys(text: string, input: object): boolean {
  let members = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === '\\') i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === ':') members++;
  }

  const pending: object[] = [input];
  while (pending.length) {
    const node = pending.pop()!;
    const values: unknown[] = Array.isArray(node) ? node : Object.values(node);
    if (!Array.isArray(node)) members -= values.length;
    for (const child of values) {
      if (child && typeof child === 'object') pending.push(child);
    }
  }
  return members !== 0;
}
