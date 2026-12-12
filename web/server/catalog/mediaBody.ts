/** HTTP offsets refer to the original file, even when the browser requested a suffix. */
function byteWindow(response: Response) {
  const total = Number(response.headers.get('content-length'));
  if (response.status === 200 && Number.isSafeInteger(total) && total > 0) return { start: 0, end: total - 1, total };
  if (response.status !== 206) return;
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') ?? '');
  if (!match) return;
  const [start, end, size] = match.slice(1).map(Number);
  if (!Number.isSafeInteger(size) || start > end || end >= size || (total && end - start + 1 !== total)) return;
  return { start, end, total: size };
}

type Resume = (range: string, etag: string) => Promise<Response>;

/** Stream a single HTTP representation. An If-Range miss must never splice a new version into a playing track. */
export async function* mediaBody(response: Response, resume: Resume, signal: AbortSignal, idleMs: number) {
  const window = byteWindow(response);
  const etag = response.headers.get('etag');
  const type = response.headers.get('content-type');
  let offset = window?.start ?? 0;
  for (let attempt = 0; ; attempt++) {
    const reader = response.body!.getReader();
    let failure: unknown;
    try {
      while (true) {
        signal.throwIfAborted();
        const idle = setTimeout(() => {
          failure = new Error('音訊串流逾時。');
          void reader.cancel().catch(() => {});
        }, idleMs).unref();
        let chunk;
        try { chunk = await reader.read(); }
        catch (error) { failure = error; break; }
        finally { clearTimeout(idle); }
        if (chunk.done) break;
        if (window && offset + chunk.value.length > window.end + 1) throw new Error('音訊超出請求範圍。');
        offset += chunk.value.length;
        yield chunk.value;
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    signal.throwIfAborted();
    if (!window) {
      if (failure) throw failure;
      return;
    }
    if (offset === window.end + 1) return;
    if (attempt >= 2 || !etag?.startsWith('"')) throw failure ?? new Error('音訊串流中斷。');
    response = await resume(`bytes=${offset}-${window.end}`, etag);
    const range = byteWindow(response);
    if (response.status !== 206 || !response.body || range?.start !== offset || range.end !== window.end ||
        range.total !== window.total || response.headers.get('etag') !== etag ||
        response.headers.get('content-type') !== type || response.headers.has('x-accel-redirect') ||
        (response.headers.get('content-encoding') ?? 'identity') !== 'identity') {
      await response.body?.cancel();
      throw new Error('續傳的音訊範圍或版本不一致。');
    }
  }
}
