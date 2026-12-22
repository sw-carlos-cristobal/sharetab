/**
 * Route handlers have no body size limit of their own (Next.js's applies to server actions and
 * middleware), so `req.json()` and `req.formData()` hold whatever a client sends in memory
 * before anything checks it. Read a body from outside with this first.
 */

/**
 * The request's body, or null when it's over `maxBytes`. A declared length over the limit is refused
 * without reading; a body that declares none, or less than it sends, is dropped once it passes the
 * limit.
 */
export async function readBodyUpTo(req: Request, maxBytes: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(req.headers.get('content-length')) > maxBytes) return null;
  if (!req.body) return new Uint8Array();

  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = req.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }

  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

/** The answer to a body over a limit that no page of ours sends, so it isn't translated. */
export function bodyTooLarge(): Response {
  return Response.json({ error: 'Request body too large' }, { status: 413 });
}
