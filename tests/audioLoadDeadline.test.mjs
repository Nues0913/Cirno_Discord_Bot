import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { PassThrough } from 'node:stream';
import { createAudioResource, StreamType } from '@discordjs/voice';
import { MusicPlayer } from '../dist/features/music/playback/player.js';
import { PlaybackEngine } from '../dist/features/music/playback/engine.js';
import { MusicSession } from '../dist/features/music/playback/session.js';
import { VoiceSessionManager } from '../dist/features/voice/sessionManager.js';
import { createRemoteDownloadedAudio } from '../dist/features/music/audio/remoteAudio.js';
import logger from '../dist/shared/logging/logger.js';

test('a real slow drip is aborted by the total loading budget and the guild task waits for file cleanup', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cirno-load-deadline-'));
    let began, closed, chunks = 0;
    const started = new Promise(resolve => { began = resolve; });
    const disconnected = new Promise(resolve => { closed = resolve; });
    const server = createServer((_request, response) => {
        response.writeHead(200, { 'Content-Type': 'audio/mp4', 'Content-Length': '5000' });
        response.write(Buffer.alloc(10)); chunks++;
        const drip = setInterval(() => { chunks++; response.write(Buffer.alloc(10)); }, 60);
        response.on('close', () => { clearInterval(drip); closed(); });
        began();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const keys = ['REMOTE_MUSIC_API_URL', 'REMOTE_MUSIC_API_TOKEN', 'REMOTE_MUSIC_CACHE_DIRECTORY'];
    const saved = keys.map(key => process.env[key]);
    process.env.REMOTE_MUSIC_API_URL = `http://127.0.0.1:${server.address().port}/`;
    process.env.REMOTE_MUSIC_API_TOKEN = 'deadline-fixture'; process.env.REMOTE_MUSIC_CACHE_DIRECTORY = directory;
    t.after(async () => {
        server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
        keys.forEach((key, index) => { if (saved[index] === undefined) delete process.env[key]; else process.env[key] = saved[index]; });
        await rm(directory, { recursive: true, force: true });
    });
    const errors = []; t.mock.method(logger, 'error', error => errors.push(error));
    const player = new MusicPlayer();
    const channel = { id: 'voice', guild: { id: 'deadline-guild', voiceStates: { cache: new Map([['user', { channelId: 'voice' }]]) } } };
    const session = new MusicSession(channel, new VoiceSessionManager().acquire(channel.guild.id, 'music'), () => ({ update() {}, attach() {} }));
    const track = { source: 'remote', id: '00000000-0000-4000-8000-000000000001', title: 'Slow MP4', mimeType: 'audio/mp4', byteSize: 5000, sha256: 'a'.repeat(64) };
    session.queue.add({ track, requestedBy: 'User' });
    player.sessions.set(channel.guild.id, session); session.lease.onDispose(() => player.dispose(session));
    let loadSignal;
    player.playback = new PlaybackEngine({ end: (current, notice) => player.end(current, notice), scheduleAdvance() {} },
        (...args) => { loadSignal = args[3].signal; return createRemoteDownloadedAudio(...args); }, 500);
    t.after(() => player.shutdown());
    const loading = player.tasks.run(channel.guild.id, () => player.playback.advance(session, 'finished'));
    await started;
    let followingRan = false;
    const following = player.tasks.run(channel.guild.id, async () => {
        followingRan = true;
        // This proves task release waited for actual aborted pipeline and temporary-file cleanup.
        assert.deepEqual(await readdir(directory), []);
    });
    assert.equal(followingRan, false);
    await Promise.all([loading, following, disconnected]);
    assert.ok(chunks >= 2, 'The server kept sending inside the 15-second idle budget.');
    assert.equal(loadSignal.aborted, true); assert.equal(followingRan, true);
    assert.equal(session.active, false); assert.equal(errors.length, 1);
    assert.match(errors[0].message, /abort/i);
});

test('the loading budget is cleared after a stream becomes playable and does not cancel ongoing playback', async t => {
    const channel = { id: 'voice', guild: { id: 'stream-deadline-guild' } };
    const session = new MusicSession(channel, new VoiceSessionManager().acquire(channel.guild.id, 'music'), () => ({ update() {}, attach() {} }));
    session.queue.add({ track: { id: 'a', title: 'A' }, requestedBy: 'User' }); session.queue.advance('finished');
    let signal, disposed = 0;
    const engine = new PlaybackEngine({ end() {}, scheduleAdvance() {} }, async (_track, _volume, _error, controller) => {
        signal = controller.signal; return { resource: {}, dispose() { disposed++; controller.abort(); } };
    }, 10);
    t.mock.method(engine, 'attachPlayer', () => { session.status = 'playing'; });
    t.after(() => { session.clearAudio(); session.lease.release(); });
    await engine.playCurrent(session); await delay(35);
    assert.equal(session.status, 'playing'); assert.equal(signal.aborted, false); assert.equal(disposed, 0);
});

for (const scenario of ['stalled', 'slow progress']) {
    test(`buffering with ${scenario} respects both idle and total deadlines`, async t => {
        t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
        const stream = new PassThrough({ objectMode: true });
        let lastInputAt = Date.now();
        const audio = { resource: createAudioResource(stream, { inputType: StreamType.Opus }),
            remoteStream: { get lastInputAt() { return lastInputAt; } }, dispose: () => stream.destroy() };
        const session = new MusicSession({ id: 'voice' }, { active: true }, () => ({ update() {} }));
        session.connection = { subscribe() {} };
        session.queue.add({ track: { id: 'slow-track', title: 'test' }, requestedBy: 'User' });
        t.after(() => session.clearAudio());
        const errors = [];
        const engine = new PlaybackEngine({ scheduleAdvance: (_s, _token, _reason, error) => errors.push(error) }, async () => audio);
        await engine.advance(session, 'finished');
        t.mock.timers.tick(10_000);
        lastInputAt = Date.now();
        t.mock.timers.tick(10_000);
        assert.equal(errors.length, 0);
        if (scenario === 'slow progress') {
            for (let i = 0; i < 3; i++) {
                lastInputAt = Date.now();
                t.mock.timers.tick(10_000);
                assert.equal(errors.length, 0);
            }
            lastInputAt = Date.now();
        }
        t.mock.timers.tick(10_000);
        assert.equal(errors.length, 1);
        assert.match(errors[0].message, /Audio buffering timed out.*slow-track/);
    });
}

test('a remote packet gap and live volume changes keep the same player until real EOF', { timeout: 5000 }, async t => {
    const input = new PassThrough();
    const resource = createAudioResource(input, { inputType: StreamType.Raw, inlineVolume: true });
    const audio = { resource, remoteStream: { lastInputAt: Date.now() }, dispose: () => input.destroy() };
    const session = new MusicSession({ id: 'voice' }, { active: true }, () => ({ update() {} }));
    const firstPacket = Promise.withResolvers();
    session.connection = { state: { status: 'ready' }, subscribe(player) { player.subscribe(this); },
        prepareAudioPacket() { firstPacket.resolve(); }, dispatchAudio() {}, setSpeaking() {} };
    session.queue.add({ track: { id: 'remote', title: 'gap' }, requestedBy: 'User' });
    t.after(() => session.clearAudio());
    const events = [];
    const finished = Promise.withResolvers();
    const engine = new PlaybackEngine({ scheduleAdvance(_session, _token, reason) {
        events.push(reason); finished.resolve();
    } }, async () => audio);
    const frame = Buffer.alloc(960 * 2 * 2);
    for (let i = 0; i < frame.length; i += 2) frame.writeInt16LE(Math.round(1000 * Math.sin(i * 0.05)), i);
    input.write(frame);
    await engine.advance(session, 'finished');
    const player = session.player;
    await firstPacket.promise;
    await delay(400); // The library default would end playback after five missing 20 ms packets.
    assert.equal(resource.playbackDuration, 20);
    assert.deepEqual(events, []);
    for (const volume of [100, 300, 500]) {
        await engine.control(session, 'volume', volume);
        assert.equal(resource.volume.volume, volume / 100);
    }
    assert.equal(session.player, player);
    assert.equal(session.audio, audio);
    input.end(frame);
    await finished.promise;
    assert.equal(resource.playbackDuration, 40);
    assert.deepEqual(events, ['finished']);
});

test('decoder failure, player error and Idle advance once, and an obsolete decoder cannot disturb the new generation', async t => {
    const session = new MusicSession({ id: 'voice' }, { active: true }, () => ({ update() {} }));
    session.connection = { subscribe() {} };
    session.queue.add({ track: { id: 'song', title: 'Song' }, requestedBy: 'User' });
    t.after(() => session.clearAudio());
    const events = [], errors = [];
    const engine = new PlaybackEngine({
        scheduleAdvance: (_session, generation, reason, error) => events.push({ generation, reason, error })
    }, async (_track, _volume, fail) => {
        errors.push(fail);
        const input = new PassThrough({ objectMode: true });
        return { resource: createAudioResource(input, { inputType: StreamType.Opus }), dispose: () => input.destroy() };
    });
    await engine.advance(session, 'finished');
    const old = session.generation;
    await engine.playCurrent(session);
    errors[0](new Error('stale'));
    assert.equal(events.length, 0);
    const failure = new Error('upstream closed');
    errors[1](failure);
    session.player.emit('error', new Error('decoder closed'));
    session.player.emit('idle');
    assert.deepEqual(events, [{ generation: old + 1, reason: 'error', error: failure }]);
});
