import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { MAX_VOLUME_PERCENT, type PlayerCommand as BrowserCommand, type CommandResult } from '../../contracts/index.js';
import type { PlayerCommand, MusicTrack } from '../../../dist/features/music/api.js';
import type { WebConfig } from '../config/index.js';
import type { MusicClient, Song } from '../integrations/music.js';
import { authorizeWrite, requestCancellation, type AuthGuard, type SessionInspector } from '../http/guards.js';
import { object, snowflake, uuid, WebError } from '../http/errors.js';
import { registerPlaybackEvents } from './events.js';
import type { MusicControlPort, PlaylistResolver } from './ports.js';

const integer = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const common = { requestId: { type: 'string', minLength: 1, maxLength: 100, pattern: '^[a-zA-Z0-9_-]+$' },
  sessionId: { anyOf: [{ type: 'string', minLength: 1, maxLength: 128 }, { type: 'null' }] }, generation: integer, queueRevision: integer };
const commandSchema = { oneOf: [
  object({ ...common, action: { const: 'enqueue' }, songIds: { type: 'array', minItems: 1, maxItems: 100, items: uuid },
    position: { enum: ['last', 'next'] } }, ['requestId', 'sessionId', 'action', 'songIds']),
  object({ ...common, action: { const: 'enqueue' }, playlistId: uuid, position: { enum: ['last', 'next'] } }, ['requestId', 'sessionId', 'action', 'playlistId']),
  object({ ...common, action: { enum: ['pause', 'resume', 'skip', 'previous', 'restart', 'shuffle', 'clear', 'stop'] } }, ['requestId', 'sessionId', 'action']),
  object({ ...common, action: { const: 'seek' }, seconds: { type: 'number', minimum: 0, maximum: 86400 } }, ['requestId', 'sessionId', 'action', 'seconds']),
  object({ ...common, action: { const: 'volume' }, percent: { type: 'integer', minimum: 0, maximum: MAX_VOLUME_PERCENT } }, ['requestId', 'sessionId', 'action', 'percent']),
  object({ ...common, action: { const: 'repeat' }, mode: { enum: ['off', 'one', 'all'] } }, ['requestId', 'sessionId', 'action', 'mode']),
  object({ ...common, action: { const: 'remove' }, position: { type: 'integer', minimum: 1, maximum: 500 } }, ['requestId', 'sessionId', 'action', 'position']),
  object({ ...common, action: { const: 'move' }, from: { type: 'integer', minimum: 1, maximum: 500 }, to: { type: 'integer', minimum: 1, maximum: 500 } }, ['requestId', 'sessionId', 'action', 'from', 'to']),
] };

const remoteTrack = (song: Song): MusicTrack => ({ source: 'remote', id: song.id, title: song.title,
  ...(song.artist ? { artist: song.artist } : {}), ...(song.durationSeconds ? { duration: song.durationSeconds } : {}),
  mimeType: song.mimeType, byteSize: song.byteSize, sha256: song.sha256 });

export function registerPlayback(app: FastifyInstance, music: MusicClient, bot: MusicControlPort,
  guard: AuthGuard, auth: SessionInspector, config: WebConfig, resolvePlaylist: PlaylistResolver): () => void {
  const requests = new Map<string, { fingerprint: string; expires: number; pending: boolean; result: Promise<CommandResult> }>();
  const guildPending = new Map<string, number>();
  const guildUrgent = new Map<string, number>();
  const commandControllers = new Set<AbortController>();
  const urgentControllers = new Set<AbortController>();
  let closed = false;
  const prune = () => {
    const now = Date.now();
    for (const [key, entry] of requests) if (!entry.pending && entry.expires <= now) requests.delete(key);
  };
  app.get('/web/api/voice/contexts', async request => ({ items: await bot.voiceContexts((await guard.requireSession(request)).discordId) }));
  app.get<{ Params: { guildId: string } }>('/web/api/player/:guildId', { schema: { params: object({ guildId: snowflake }) } }, async request =>
    bot.snapshot((await guard.requireSession(request)).discordId, request.params.guildId));
  app.post<{ Params: { guildId: string }; Body: BrowserCommand }>('/web/api/player/:guildId/commands', {
    schema: { params: object({ guildId: snowflake }), body: commandSchema },
  }, async (request, reply) => {
    const session = await authorizeWrite(guard, request);
    if (request.raw.aborted || reply.raw.destroyed) throw new WebError(504, 'REQUEST_CANCELLED', '播放器請求已取消。');
    // A slow enqueue may use the whole configured command deadline.
    reply.raw.socket?.setTimeout?.(config.commandTimeoutMs + 1000);
    const sessionToken = guard.readToken(request);
    const guildId = request.params.guildId;
    // Reauthorize even duplicate requests: leaving a channel revokes access to cached state.
    await bot.snapshot(session.discordId, guildId);
    const key = `${session.discordId}:${guildId}:${request.body.requestId}`;
    const fingerprint = createHash('sha256').update(JSON.stringify(request.body)).digest('hex');
    prune();
    const old = requests.get(key);
    if (old) {
      if (old.fingerprint !== fingerprint) throw new WebError(409, 'REQUEST_ID_CONFLICT', '同一 requestId 不可用於不同操作。');
      const result = await old.result;
      await guard.requireSession(request);
      // A deduplicated operation must never replay a previous channel's queue DTO.
      return { ...result, snapshot: await bot.snapshot(session.discordId, guildId) };
    }
    const urgent = request.body.action === 'stop' || request.body.action === 'skip';
    const pendingCounts = urgent ? guildUrgent : guildPending;
    const controllers = urgent ? urgentControllers : commandControllers;
    const pendingLimit = urgent ? 2 : config.commandMaxPendingPerGuild;
    if (closed || requests.size >= (urgent ? 1056 : 1024) || controllers.size >= (urgent ? 16 : 64) || (pendingCounts.get(guildId) ?? 0) >= pendingLimit) {
      throw new WebError(429, 'COMMAND_LIMIT', '播放器操作等待已達上限，請稍後重試。');
    }
    const controller = new AbortController();
    controllers.add(controller);
    pendingCounts.set(guildId, (pendingCounts.get(guildId) ?? 0) + 1);
    const cancellation = requestCancellation(request, reply);
    const signal = AbortSignal.any([controller.signal, cancellation.signal]);
    const expiresAt = Date.now() + config.commandTimeoutMs;
    const timer = setTimeout(() => controller.abort(), config.commandTimeoutMs);
    timer.unref();
    let checkingSession = false;
    const sessionRecheck = setInterval(() => {
      if (checkingSession || signal.aborted) return;
      checkingSession = true;
      void auth.authenticate(sessionToken ?? '', { touch: false }).then(current => {
        if (!current || current.scope !== 'full' || current.tokenHash !== session.tokenHash) controller.abort();
      }).catch(() => controller.abort()).finally(() => { checkingSession = false; });
    }, config.sseRecheckMs);
    sessionRecheck.unref();
    const execute = async (): Promise<CommandResult> => {
      let command: PlayerCommand;
      let skipped = 0;
      if (request.body.action === 'enqueue') {
        let tracks: MusicTrack[];
        if (request.body.playlistId) {
          const playlist = await music.getPlaylist(session.discordId, request.body.playlistId, signal);
          const resolved = await resolvePlaylist(playlist.entries, signal);
          tracks = resolved.tracks;
          skipped = resolved.unavailable.length;
        } else {
          const songs = await music.resolveSongs(request.body.songIds!, signal);
          tracks = songs.map(remoteTrack);
        }
        if (!tracks.length) throw new WebError(400, 'NO_PLAYABLE_TRACKS', '清單沒有此 Bot 可以播放的歌曲。');
        command = { action: 'enqueue', tracks, next: request.body.position === 'next' };
      } else {
        // Drop HTTP identity/request fields before crossing the neutral Bot boundary.
        const { requestId: _requestId, sessionId: _sessionId, generation: _generation, queueRevision: _queueRevision, ...action } = request.body;
        command = action as PlayerCommand;
      }
      // Metadata waits happen outside the guild queue; verify the website session once more afterwards.
      const current = await guard.requireSession(request);
      if (current.discordId !== session.discordId || current.tokenHash !== session.tokenHash) throw new WebError(401, 'UNAUTHORIZED', '登入已失效。');
      if (signal.aborted || expiresAt <= Date.now()) throw new WebError(504, 'REQUEST_EXPIRED', '操作已取消或逾時，請重新查看播放器。');
      const snapshot = await bot.execute(session.discordId, guildId, command, {
        sessionId: request.body.sessionId, generation: request.body.generation, queueRevision: request.body.queueRevision,
        expiresAt, signal,
      });
      return { snapshot, ...(skipped ? { skipped } : {}) };
    };
    const entry = { fingerprint, expires: 0, pending: true, result: execute() };
    entry.result = entry.result.finally(() => {
      entry.pending = false;
      entry.expires = Date.now() + 5 * 60_000;
      clearTimeout(timer);
      clearInterval(sessionRecheck);
      cancellation.dispose();
      controllers.delete(controller);
      const count = (pendingCounts.get(guildId) ?? 1) - 1;
      if (count) pendingCounts.set(guildId, count); else pendingCounts.delete(guildId);
    });
    requests.set(key, entry);
    return entry.result;
  });

  const closeEvents = registerPlaybackEvents(app, bot, guard, auth, config);
  return () => {
    closed = true;
    closeEvents();
    for (const controller of commandControllers) controller.abort();
    for (const controller of urgentControllers) controller.abort();
    commandControllers.clear();
    urgentControllers.clear();
    requests.clear();
    guildPending.clear();
    guildUrgent.clear();
  };
}
