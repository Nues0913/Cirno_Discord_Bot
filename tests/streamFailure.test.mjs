import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import ffmpeg from 'ffmpeg-static';
import Opus from 'opusscript';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createRemoteStreamAudio } from '../dist/features/music/audio/remoteAudio.js';
import { openVerifiedAudio } from '../dist/features/music/audio/verifiedAudio.js';

const wav = Buffer.alloc(44 + 64_000);
wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
wav.write('data', 36); wav.writeUInt32LE(64_000, 40);
for (let i = 44; i < wav.length; i += 2) wav.writeInt16LE(Math.round(3000 * Math.sin(i * 0.05)), i);
const track = { source: 'remote', id: '00000000-0000-4000-8000-000000000003', title: 'stream fixture',
    duration: 4, mimeType: 'audio/wav', byteSize: wav.length, sha256: createHash('sha256').update(wav).digest('hex') };
const partial = wav.subarray(0, 32_044);

async function server(t, handler) {
    const instance = createServer(handler);
    await new Promise(resolve => instance.listen(0, '127.0.0.1', resolve));
    const keys = ['REMOTE_MUSIC_API_URL', 'REMOTE_MUSIC_API_TOKEN'];
    const previous = keys.map(key => process.env[key]);
    process.env.REMOTE_MUSIC_API_URL = `http://127.0.0.1:${instance.address().port}/`;
    process.env.REMOTE_MUSIC_API_TOKEN = 'stream-fixture-secret';
    t.after(async () => {
        keys.forEach((key, i) => {
            if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i];
        });
        instance.closeAllConnections();
        await new Promise(resolve => instance.close(resolve));
    });
}

test('interrupted HTTP audio reports received bytes and socket cause without credentials', { timeout: 5000 }, async t => {
    await server(t, (_req, res) => {
        res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': String(wav.length) });
        res.write(partial);
        const timer = setTimeout(() => res.destroy(), 100);
        res.on('close', () => clearTimeout(timer));
    });
    const errors = [];
    let receivedError;
    const failure = new Promise(resolve => { receivedError = resolve; });
    const audio = await createRemoteStreamAudio(track, 70, error => { errors.push(error); receivedError(error); }, new AbortController());
    t.after(() => audio.dispose());
    const error = await failure;
    assert.match(error.message, /遠端音檔串流失敗/);
    assert.ok(error.message.includes(`${partial.length}/${wav.length} bytes`), error.message);
    assert.match(error.message, /UND_ERR_SOCKET/);
    assert.equal(error.cause.message, 'terminated');
    assert.ok(!error.message.includes(process.env.REMOTE_MUSIC_API_TOKEN));
    assert.ok(!error.message.includes(process.env.REMOTE_MUSIC_API_URL));
    await delay(200);
    assert.equal(errors.length, 1);
});

test('HTTP interruption followed by a decoder failure reports only one playback failure', { timeout: 5000 }, async t => {
    await server(t, (_req, res) => {
        res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': String(wav.length) });
        res.write(Buffer.alloc(partial.length));
        const timer = setTimeout(() => res.destroy(), 100);
        res.on('close', () => clearTimeout(timer));
    });
    const errors = [];
    let receivedError;
    const failure = new Promise(resolve => { receivedError = resolve; });
    const audio = await createRemoteStreamAudio(track, 70, error => { errors.push(error); receivedError(error); }, new AbortController());
    t.after(() => audio.dispose());
    await failure;
    await delay(300);
    assert.equal(errors.length, 1);
});

test('disposing an active HTTP stream cancels the transfer without reporting playback failure', { timeout: 5000 }, async t => {
    let closed;
    const connectionClosed = new Promise(resolve => { closed = resolve; });
    await server(t, (_req, res) => {
        res.on('close', closed);
        res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': String(wav.length) });
        res.write(partial);
    });
    const errors = [];
    const audio = await createRemoteStreamAudio(track, 70, error => errors.push(error), new AbortController());
    t.after(() => audio.dispose());
    audio.dispose();
    await connectionClosed;
    await delay(100);
    assert.equal(errors.length, 0);
});

const headers = { 'accept-ranges': 'bytes', etag: '"v1"' };
function partialHeaders(start, size) {
    return { ...headers, 'content-range': `bytes ${start}-${size - 1}/${size}`, 'content-length': size - start };
}
function disconnect(res, bytes) {
    res.write(bytes, () => { setTimeout(() => res.destroy(), 30); });
}
async function verified(song = track, controller = new AbortController()) {
    const body = await openVerifiedAudio(song, controller, { streaming: true });
    return Buffer.from(await new Response(body).arrayBuffer());
}

test('a connection reset before receiving headers retries the GET without a range', { timeout: 5000 }, async t => {
    const ranges = [];
    await server(t, (req, res) => {
        ranges.push(req.headers.range);
        if (ranges.length === 1) res.destroy();
        else res.writeHead(200, headers).end(wav);
    });
    assert.deepEqual(await verified(), wav);
    assert.deepEqual(ranges, [undefined, undefined]);
});

test('a transient 503 during resume retries the same offset without replaying audio', { timeout: 5000 }, async t => {
    const ranges = [];
    await server(t, (req, res) => {
        ranges.push(req.headers.range);
        if (ranges.length === 1) { res.writeHead(200, headers); disconnect(res, partial); }
        else if (ranges.length === 2) res.writeHead(503).end();
        else res.writeHead(206, partialHeaders(partial.length, wav.length)).end(wav.subarray(partial.length));
    });
    assert.deepEqual(await verified(), wav);
    assert.deepEqual(ranges, [undefined, `bytes=${partial.length}-`, `bytes=${partial.length}-`]);
});

test('the PCM buffer absorbs jitter without delaying live gain changes by seconds', { timeout: 5000 }, async t => {
    await server(t, (_req, res) => res.writeHead(200, headers).end(wav));
    const old = process.env.REMOTE_MUSIC_BUFFER_SECONDS;
    process.env.REMOTE_MUSIC_BUFFER_SECONDS = '3';
    t.after(() => {
        if (old === undefined) delete process.env.REMOTE_MUSIC_BUFFER_SECONDS;
        else process.env.REMOTE_MUSIC_BUFFER_SECONDS = old;
    });
    const errors = [];
    const audio = await createRemoteStreamAudio(track, 500, error => errors.push(error), new AbortController());
    const decoder = new Opus(48000, 2, Opus.Application.AUDIO);
    t.after(() => { decoder.delete(); audio.dispose(); });
    const stream = audio.resource.playStream;
    await once(stream, 'readable');
    const peak = packet => {
        const pcm = decoder.decode(packet);
        let highest = 0;
        for (let i = 0; i < pcm.length; i += 2) highest = Math.max(highest, Math.abs(pcm.readInt16LE(i)));
        return highest;
    };
    assert.ok(peak(stream.read()) > 8000, '500% reaches the encoded packet');
    audio.resource.volume.setVolume(0);
    let packets = 1;
    for await (const packet of stream) {
        const level = peak(packet);
        if (++packets === 10) {
            assert.ok(level < 100, 'muted within 180 ms of audio');
            audio.resource.volume.setVolume(1);
        }
        if (packets === 20) assert.ok(level > 1500 && level < 5000, '100% restored');
    }
    assert.equal(packets, 200);
    assert.deepEqual(errors, []);
});

test('a server that sends a compressed full response is verified using the original audio bytes', { timeout: 5000 }, async t => {
    const compressed = gzipSync(wav);
    await server(t, (_req, res) => res.writeHead(200, { ...headers, 'content-encoding': 'gzip',
        'content-length': compressed.length }).end(compressed));
    assert.deepEqual(await verified(), wav);
});

for (const interruption of ['closed socket', 'idle socket']) {
    test(`${interruption} recovery starts at the next byte and delivers the full verified WAV`, { timeout: 14000 }, async t => {
        const ranges = [];
        await server(t, (req, res) => {
            ranges.push(req.headers.range);
            if (!req.headers.range) {
                res.writeHead(200, { ...headers, 'content-length': wav.length });
                if (interruption === 'closed socket') disconnect(res, partial);
                else res.write(partial);
            } else {
                assert.equal(req.headers['if-range'], headers.etag);
                res.writeHead(206, partialHeaders(partial.length, wav.length)).end(wav.subarray(partial.length));
            }
        });
        const started = performance.now();
        assert.deepEqual(await verified(), wav);
        if (interruption === 'idle socket') assert.ok(performance.now() - started < 5000, 'first retry should not wait eight seconds');
        assert.deepEqual(ranges, [undefined, `bytes=${partial.length}-`]);
    });
}

test('a socket error after the last byte succeeds only when the full hash matches', { timeout: 5000 }, async t => {
    await server(t, (_req, res) => { res.writeHead(200, headers); disconnect(res, wav); });
    assert.deepEqual(await verified(), wav);
    await assert.rejects(verified({ ...track, sha256: '0'.repeat(64) }), /雜湊/);
});

test('a resume never appends an ignored range, wrong offset or a changed version', { timeout: 5000 }, async t => {
    let scenario;
    await server(t, (req, res) => {
        if (!req.headers.range) {
            res.writeHead(200, headers);
            disconnect(res, partial);
        } else if (scenario === 'ignored') res.writeHead(200, headers).end(wav);
        else {
            const range = partialHeaders(partial.length, wav.length);
            if (scenario === 'offset') range['content-range'] = `bytes 0-${wav.length - 1}/${wav.length}`;
            if (scenario === 'version') range.etag = '"v2"';
            res.writeHead(206, range).end(wav.subarray(partial.length));
        }
    });
    for (scenario of ['ignored', 'offset', 'version']) await assert.rejects(verified(), /續傳/);
});

test('repeated interruptions stop after two retry requests', { timeout: 5000 }, async t => {
    const ranges = [];
    await server(t, (req, res) => {
        const start = ranges.length * 1000;
        ranges.push(req.headers.range);
        res.writeHead(start ? 206 : 200, start ? partialHeaders(start, wav.length) : headers);
        disconnect(res, wav.subarray(start, start + 1000));
    });
    await assert.rejects(verified(), /terminated|不完整/);
    assert.deepEqual(ranges, [undefined, 'bytes=1000-', 'bytes=2000-']);
});

test('stopping playback cancels an in-flight resume', { timeout: 5000 }, async t => {
    const resumed = Promise.withResolvers();
    const disconnected = Promise.withResolvers();
    let requests = 0;
    await server(t, (req, res) => {
        requests++;
        if (!req.headers.range) {
            res.writeHead(200, headers); disconnect(res, partial);
        } else {
            res.on('close', disconnected.resolve);
            res.writeHead(206, partialHeaders(partial.length, wav.length)); res.flushHeaders();
            resumed.resolve();
        }
    });
    const controller = new AbortController();
    const result = assert.rejects(verified(track, controller), /stopped/);
    await resumed.promise;
    controller.abort(new Error('stopped'));
    await Promise.all([result, disconnected.promise]);
    assert.equal(requests, 2);
});

test('a large ID3 tag can finish after Discord receives audio and is still verified', { timeout: 15000 }, async t => {
    const encoded = spawnSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=12',
        '-c:a', 'libmp3lame', '-b:a', '128k', '-id3v2_version', '0', '-write_xing', '0', '-f', 'mp3', 'pipe:1']);
    assert.equal(encoded.status, 0, encoded.stderr.toString());
    const tagSize = 256 * 1024;
    const tag = Buffer.alloc(10 + tagSize);
    tag.set([0x49, 0x44, 0x33, 4, 0, 0, 0, 16, 0, 0]); // synchsafe size of the ID3v2.4 payload
    const bytes = Buffer.concat([tag, encoded.stdout]);
    const song = { ...track, duration: 12, mimeType: 'audio/mpeg', byteSize: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex') };
    let finishTag, mode = 'wait';
    const requests = [];
    await server(t, (req, res) => {
        requests.push(req.headers.range);
        if (req.headers.range) {
            assert.equal(req.headers.range, `bytes=${tag.length}-`);
            if (mode === 'ignore') res.writeHead(200, headers).end(bytes);
            else res.writeHead(206, partialHeaders(tag.length, bytes.length)).end(encoded.stdout);
        } else {
            res.writeHead(200, { ...headers, 'content-length': bytes.length });
            res.write(bytes.subarray(0, 20));
            finishTag = () => res.end(bytes.subarray(20));
            if (mode !== 'wait') finishTag();
        }
    });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error('No audio before ID3 finished')), 6000);
    const errors = [];
    const audio = await createRemoteStreamAudio(song, 500, error => errors.push(error), controller);
    t.after(() => { clearTimeout(timeout); audio.dispose(); });
    let packets = 0;
    for await (const packet of audio.resource.playStream) {
        assert.ok(packet.length);
        if (++packets === 1) { clearTimeout(timeout); finishTag(); }
    }
    assert.ok(Math.abs(packets * 0.02 - song.duration) < 0.15);
    assert.deepEqual(errors, []);
    assert.deepEqual(requests, [undefined, `bytes=${tag.length}-`]);

    mode = 'corrupt';
    bytes[200 * 1024] ^= 1; // Beyond the initial chunk and outside the range sent to the decoder.
    await assert.rejects(verified(song), /雜湊/);
    bytes[200 * 1024] ^= 1;
    mode = 'ignore';
    assert.deepEqual(await verified(song), bytes);
});
