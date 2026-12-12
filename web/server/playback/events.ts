import type { FastifyInstance } from 'fastify';
import type { WebConfig } from '../config/index.js';
import { object, snowflake, WebError } from '../http/errors.js';
import type { AuthGuard, SessionInspector } from '../http/guards.js';
import type { MusicControlPort } from './ports.js';

/** Each web app owns its subscriptions. Closing a page never stops shared voice playback. */
export function registerPlaybackEvents(app: FastifyInstance, bot: Pick<MusicControlPort, 'snapshot' | 'subscribe'>,
  guard: AuthGuard, auth: SessionInspector, config: WebConfig): () => void {
  const clients = new Set<() => void>();
  const userClients = new Map<string, number>();
  let closed = false;
  app.get<{ Params: { guildId: string } }>('/web/api/player/:guildId/events', { schema: { params: object({ guildId: snowflake }) } }, async (request, reply) => {
    const session = await guard.requireSession(request);
    const token = guard.readToken(request);
    if (!token) throw new WebError(401, 'UNAUTHORIZED', '請重新登入。');
    const guildId = request.params.guildId;
    await bot.snapshot(session.discordId, guildId);
    if (closed || request.raw.aborted || reply.raw.destroyed) throw new WebError(504, 'REQUEST_CANCELLED', '同步請求已取消。');
    if (clients.size >= config.sseMaxConnections || (userClients.get(session.discordId) ?? 0) >= config.sseMaxPerUser) {
      throw new WebError(429, 'EVENT_LIMIT', '即時同步連線已達上限。');
    }
    reply.hijack();
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'private, no-store',
      connection: 'keep-alive', 'x-accel-buffering': 'no' });
    let stopped = false;
    let sequence = 0;
    let busy = false;
    let dirty = false;
    let unsubscribe = () => {};
    let interval: ReturnType<typeof setInterval>;
    const cleanup = () => {
      if (stopped) return;
      stopped = true;
      clearInterval(interval);
      try { unsubscribe(); } catch { /* A subscriber cleanup cannot stop the shared Bot. */ }
      request.raw.off('aborted', cleanup);
      reply.raw.off('close', cleanup);
      reply.raw.off('drain', onDrain);
      clients.delete(cleanup);
      const count = (userClients.get(session.discordId) ?? 1) - 1;
      if (count > 0) userClients.set(session.discordId, count); else userClients.delete(session.discordId);
      reply.raw.end();
    };
    const unavailable = () => {
      if (!stopped && !reply.raw.destroyed && reply.raw.writableLength < 64 * 1024) {
        // A generic invalidation contains no voice/session data after access is lost.
        reply.raw.write('event: unavailable\ndata: {"code":"STATE_UNAVAILABLE"}\n\n');
      }
      cleanup();
    };
    clients.add(cleanup);
    userClients.set(session.discordId, (userClients.get(session.discordId) ?? 0) + 1);
    request.raw.once('aborted', cleanup);
    reply.raw.once('close', cleanup);
    const send = async (heartbeat = false) => {
      if (stopped) return;
      // Playback may become ready while we are still authorizing a connecting snapshot.
      // Coalesce changes into one follow-up read instead of dropping the last event.
      if (busy) { dirty = true; return; }
      if (reply.raw.writableNeedDrain) {
        if (heartbeat) return cleanup();
        reply.raw.off('drain', onDrain).once('drain', onDrain);
        return;
      }
      busy = true;
      try {
        const current = await auth.authenticate(token, { touch: false });
        if (!current || current.scope !== 'full' || current.discordId !== session.discordId) return unavailable();
        // snapshot checks Gateway + live voice membership on every send, including reconnect.
        const snapshot = await bot.snapshot(session.discordId, guildId);
        if (stopped) return;
        const frame = `id: ${++sequence}\nevent: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`;
        // A complete 100-song snapshot may exceed the socket high-water mark.
        // write(false) means accepted but backpressured. Bound the backlog to one frame.
        if (Buffer.byteLength(frame) > 1024 * 1024 || reply.raw.writableNeedDrain) return cleanup();
        reply.raw.write(frame);
      } catch { unavailable(); }
      finally {
        busy = false;
        if (dirty && !stopped) {
          dirty = false;
          void send().catch(cleanup);
        }
      }
    };
    const onDrain = () => { void send().catch(cleanup); };
    try {
      unsubscribe = bot.subscribe(changedGuild => {
        if (changedGuild === guildId) void send().catch(cleanup);
      });
      interval = setInterval(() => { void send(true).catch(cleanup); }, config.sseRecheckMs);
      interval.unref();
      // Never replay Last-Event-ID from a previous voice channel or session.
      await send();
    } catch { cleanup(); }
  });
  return () => {
    closed = true;
    for (const cleanup of [...clients]) cleanup();
  };
}
