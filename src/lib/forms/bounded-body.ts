class BodyError extends Error {
  readonly status: 400 | 413 | 415;

  constructor(status: 400 | 413 | 415) {
    super('Invalid request body');
    this.status = status;
  }
}

export function bodyErrorStatus(error: unknown): 400 | 413 | 415 {
  return error instanceof BodyError ? error.status : 400;
}

// The edge may supply a decoded chunked stream with no declared length.
// Count bytes before decoding, including when a UTF-8 character spans chunks.
export async function readBoundedText(request: Request, maxBytes: number): Promise<string> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new BodyError(400);
    const length = request.headers.get('content-length');
    const transfer = request.headers.get('transfer-encoding')?.toLowerCase();
    const encoding = request.headers.get('content-encoding')?.toLowerCase();
    if (length !== null && (!/^\d+$/.test(length) || transfer !== undefined)) throw new BodyError(400);
    if (transfer !== undefined && transfer !== 'chunked') throw new BodyError(400);
    if (encoding !== undefined && encoding !== 'identity') throw new BodyError(415);
    const declared = length === null ? null : Number(length);
    if (declared !== null && declared > maxBytes) throw new BodyError(413);

    reader = request.body?.getReader();
    if (!reader) throw new BodyError(400);
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let size = 0;
    let text = '';
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maxBytes) throw new BodyError(413);
      if (declared !== null && size > declared) throw new BodyError(400);
      text += decoder.decode(chunk.value, { stream: true });
    }
    if (declared !== null && size !== declared) throw new BodyError(400);
    return text + decoder.decode();
  } catch (error) {
    // A Pages clone can retain another branch. Its lifetime must not delay rejection.
    void (reader ?? request.body)?.cancel().catch(() => {});
    throw error;
  } finally {
    reader?.releaseLock();
  }
}
