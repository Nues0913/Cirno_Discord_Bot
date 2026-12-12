import type { FastifyInstance } from 'fastify';
import type { MusicClient } from '../integrations/music.js';
import type { AuthGuard } from '../http/guards.js';
import { object, upstreamError, uuid, WebError } from '../http/errors.js';

/**
 * Proxies `GET /v1/songs/:id/cover` from music_server.
 *
 * A song list renders many covers at once, while music_server's Nginx allows about
 * 10 requests/s shared with the Bot. So upstream calls are throttled, coalesced per song
 * and cached in memory (revalidated with the upstream ETag); "no cover" is cached too.
 */
export interface CoverOptions {
  apiTimeoutMs: number;
  maxConcurrent?: number;
  minIntervalMs?: number;
  maxQueue?: number;
  cacheBytes?: number;
  freshMs?: number;
  missingMs?: number;
}
type Image = { kind: 'image'; type: string; etag: string; body: Buffer; checkedAt: number };
type Missing = { kind: 'missing'; checkedAt: number };
type Entry = Image | Missing;

const MAX_COVER_BYTES = 5 * 1024 * 1024;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const BROWSER_CACHE = 'private, max-age=86400';
const MISSING_CACHE = 'private, max-age=600';

export function registerCover(app: FastifyInstance, music: MusicClient, guard: AuthGuard, options: CoverOptions): () => void {
  const maxConcurrent = options.maxConcurrent ?? 3;
  const minIntervalMs = options.minIntervalMs ?? 120;
  const maxQueue = options.maxQueue ?? 200;
  const cacheBytes = options.cacheBytes ?? 48 * 1024 * 1024;
  const freshMs = options.freshMs ?? 6 * 60 * 60 * 1000;
  const missingMs = options.missingMs ?? 10 * 60 * 1000;
  const lifecycle = new AbortController();
  const cache = new Map<string, Entry>();
  const inflight = new Map<string, Promise<Entry>>();
  const waiting: Array<() => void> = [];
  let cachedBytes = 0;
  let active = 0;
  let nextStartAt = 0;

  function remember(id: string, entry: Entry) {
    const old = cache.get(id);
    if (old?.kind === 'image') cachedBytes -= old.body.length;
    cache.delete(id);
    if (entry.kind === 'image' && entry.body.length > cacheBytes) return;
    cache.set(id, entry);
    if (entry.kind === 'image') cachedBytes += entry.body.length;
    // Map iteration order is insertion order: the first keys are least recently used.
    for (const [key, value] of cache) {
      if (cachedBytes <= cacheBytes && cache.size <= 5000) break;
      cache.delete(key);
      if (value.kind === 'image') cachedBytes -= value.body.length;
    }
  }
  function lookup(id: string) {
    const entry = cache.get(id);
    if (entry) { cache.delete(id); cache.set(id, entry); }
    return entry;
  }
  async function slot() {
    if (active >= maxConcurrent) {
      if (waiting.length >= maxQueue) throw new WebError(503, 'COVER_BUSY', '封面請求過多，請稍後再試。');
      await new Promise<void>(resolve => waiting.push(resolve));
    }
    active++;
    const wait = Math.max(0, nextStartAt - Date.now());
    nextStartAt = Date.now() + wait + minIntervalMs;
    if (wait) await new Promise(resolve => setTimeout(resolve, wait));
  }
  function release() { active--; waiting.shift()?.(); }

  async function readCapped(response: Response, idleTimer: NodeJS.Timeout): Promise<Buffer | null> {
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > MAX_COVER_BYTES) { await response.body?.cancel(); return null; }
    const reader = response.body?.getReader();
    if (!reader) return null;
    const chunks: Uint8Array[] = []; let size = 0;
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (chunk.value.byteLength) idleTimer.refresh();
      size += chunk.value.byteLength;
      if (size > MAX_COVER_BYTES) { await reader.cancel(); return null; }
      chunks.push(chunk.value);
    }
    return Buffer.concat(chunks);
  }
  async function fetchCover(id: string, previous: Image | undefined): Promise<Entry> {
    await slot();
    const idle = new AbortController();
    const idleTimer = setTimeout(() => idle.abort(), options.apiTimeoutMs).unref();
    const deadline = AbortSignal.timeout(Math.max(options.apiTimeoutMs, 120_000));
    try {
      if (lifecycle.signal.aborted) throw new WebError(503, 'COVER_UNAVAILABLE', '封面服務已停止。');
      const response = await music.fetch(music.url(`v1/songs/${id}/cover`), {
        headers: { ...music.headers(), accept: 'image/*', ...(previous ? { 'if-none-match': previous.etag } : {}) },
        signal: AbortSignal.any([idle.signal, deadline, lifecycle.signal]), redirect: 'error',
      });
      idleTimer.refresh();
      if (response.status === 304 && previous) { await response.body?.cancel(); return { ...previous, checkedAt: Date.now() }; }
      if (response.status === 404) { await response.body?.cancel(); return { kind: 'missing', checkedAt: Date.now() }; }
      if (response.status !== 200) { await response.body?.cancel(); throw upstreamError(response.status); }
      const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? '';
      // music_server sniffs the bytes already; anything else is treated as "no cover", never forwarded.
      if (!IMAGE_TYPES.has(type)) { await response.body?.cancel(); return { kind: 'missing', checkedAt: Date.now() }; }
      const body = await readCapped(response, idleTimer);
      if (!body?.length) return { kind: 'missing', checkedAt: Date.now() };
      const etag = response.headers.get('etag');
      return { kind: 'image', type, body, etag: etag && etag.length <= 200 && !/[\r\n]/.test(etag) ? etag : `"${id}-${body.length}"`, checkedAt: Date.now() };
    } catch (error) {
      if (error instanceof WebError) throw error;
      throw new WebError(idle.signal.aborted || deadline.aborted ? 504 : 502, 'COVER_UNAVAILABLE', '封面載入失敗或逾時。');
    } finally { clearTimeout(idleTimer); release(); }
  }
  async function resolve(id: string): Promise<Entry> {
    const cached = lookup(id);
    const age = cached ? Date.now() - cached.checkedAt : Infinity;
    if (cached && age < (cached.kind === 'image' ? freshMs : missingMs)) return cached;
    let pending = inflight.get(id);
    if (!pending) {
      pending = fetchCover(id, cached?.kind === 'image' ? cached : undefined)
        .then(entry => { remember(id, entry); return entry; })
        .finally(() => inflight.delete(id));
      inflight.set(id, pending);
    }
    try { return await pending; }
    catch (error) {
      // A stale image beats an error while music_server is busy.
      if (cached?.kind === 'image') return cached;
      throw error;
    }
  }

  app.get<{ Params: { id: string } }>('/web/api/songs/:id/cover', { schema: { params: object({ id: uuid }) } }, async (request, reply) => {
    await guard.requireSession(request);
    // Cover requests can queue behind other covers while music is streaming.
    reply.raw.socket?.setTimeout?.(Math.max(120_000, options.apiTimeoutMs) + 1000);
    const entry = await resolve(request.params.id);
    reply.header('x-content-type-options', 'nosniff');
    if (entry.kind === 'missing') {
      return reply.code(404).header('cache-control', MISSING_CACHE).send({ error: '這首歌曲沒有封面。', code: 'NO_COVER' });
    }
    reply.header('etag', entry.etag).header('cache-control', BROWSER_CACHE);
    const condition = request.headers['if-none-match'];
    if (typeof condition === 'string' && condition.split(',').some(value => value.trim() === entry.etag)) return reply.code(304).send();
    return reply.type(entry.type).header('content-security-policy', "default-src 'none'").send(entry.body);
  });

  return () => { lifecycle.abort(); cache.clear(); cachedBytes = 0; for (const resolveWaiter of waiting.splice(0)) resolveWaiter(); };
}
