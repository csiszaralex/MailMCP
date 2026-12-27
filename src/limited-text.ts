/**
 * Reads a fetched body as UTF-8 text, but at most maxBytes of it: beyond that the body is cancelled
 * and the caller's own error is thrown. Bytes that are not UTF-8 throw TextDecoder's TypeError.
 */
export async function readLimitedText(
  response: Response,
  maxBytes: number,
  tooLarge: () => Error,
): Promise<string> {
  const declared = Number(response.headers.get('content-length') ?? NaN);
  if (declared > maxBytes) {
    await response.body?.cancel();
    throw tooLarge();
  }
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    // The reader's chunks are typed `any` here; a fetch Response streams Uint8Array chunks.
    if (!(chunk.value instanceof Uint8Array))
      throw new TypeError('response body chunk is not bytes');
    const value = chunk.value;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(value);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
}
