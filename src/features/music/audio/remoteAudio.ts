import { ConfigurationError } from '../../../shared/logging/operationErrors.js';
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { decodeAudio, type PlaybackAudio } from './decoder.js';
import { createLocalAudio } from './localAudio.js';
import type { RemoteTrack } from '../library/remoteLibrary.js';
import { openVerifiedAudio, type AudioBody } from './verifiedAudio.js';

// Walk top-level MP4 boxes. Only a moov before the first mdat can be read
// sequentially. Unrecognized or unusually long headers keep the seekable path.
async function hasLeadingMp4Index(probe: AudioBody, controller: AbortController): Promise<boolean> {
    const reader = probe.getReader();
    const prefix = Buffer.alloc(4096);
    let filled = 0, offset = 0;
    const idle = setTimeout(() => controller.abort(new Error('讀取 M4A 檔頭逾時。')), 15_000).unref();
    try {
        while (offset + 8 <= prefix.length) {
            if (filled < offset + 8) {
                const { done, value } = await reader.read();
                if (done) return false;
                const bytes = value.subarray(0, prefix.length - filled);
                prefix.set(bytes, filled);
                filled += bytes.length;
                idle.refresh();
                continue;
            }
            const size = prefix.readUInt32BE(offset);
            const type = prefix.toString('latin1', offset + 4, offset + 8);
            if (size < 8) return false;
            if (type === 'moov') return true;
            if (!['ftyp', 'free', 'skip', 'wide'].includes(type)) return false;
            offset += size;
        }
        return false;
    } finally {
        clearTimeout(idle);
        // tee cancellation settles when the playback branch finishes too.
        void reader.cancel().catch(() => {});
        reader.releaseLock();
    }
}

function bufferSeconds(): number {
    const seconds = Number(process.env.REMOTE_MUSIC_BUFFER_SECONDS?.trim() || '3');
    if (!Number.isFinite(seconds) || seconds < 0 || seconds > 10) {
        throw new ConfigurationError('REMOTE_MUSIC_BUFFER_SECONDS 必須介於 0 到 10 秒。');
    }
    return seconds;
}

export async function createRemoteStreamAudio(
    track: RemoteTrack, volume: number, onError: (error: Error) => void, loadController: AbortController, offset = 0
): Promise<PlaybackAudio> {
    const seconds = bufferSeconds();
    const remoteStream = { receivedBytes: 0, lastInputAt: Date.now() };
    let body = await openVerifiedAudio(track, loadController, {
        streaming: true,
        progress(bytes) {
            remoteStream.receivedBytes = bytes;
            remoteStream.lastInputAt = Date.now();
        },
    });
    try {
        if (['audio/mp4', 'audio/x-m4a', 'audio/m4a'].includes(track.mimeType.split(';')[0].trim().toLowerCase())) {
            const [probe, playback] = body.tee();
            body = playback;
            if (!await hasLeadingMp4Index(probe, loadController)) {
                return playDownloadedBody(body, volume, onError, loadController, offset);
            }
        }
        const audio = decodeAudio({
            source: Readable.fromWeb(body),
            controller: loadController,
            bufferSeconds: seconds,
            describeFailure(failure) {
                const causeCode = (failure.cause as NodeJS.ErrnoException | undefined)?.code ?? (failure as NodeJS.ErrnoException).code;
                const code = causeCode && /^[A-Z0-9_]{1,64}$/.test(causeCode) ? `；${causeCode}` : '';
                const size = `${remoteStream.receivedBytes}/${track.byteSize}`;
                return new Error(`遠端音檔串流失敗（歌曲 ${track.id}；已接收 ${size} bytes${code}）：${failure.message}`, { cause: failure });
            },
        }, volume, onError, offset);
        return { ...audio, remoteStream };
    } catch (error) {
        loadController.abort();
        if (!body.locked) await body.cancel().catch(() => {});
        throw error;
    }
}

export async function createRemoteDownloadedAudio(
    track: RemoteTrack, volume: number, onError: (error: Error) => void, loadController: AbortController, offset = 0
): Promise<PlaybackAudio> {
    const body = await openVerifiedAudio(track, loadController);
    return playDownloadedBody(body, volume, onError, loadController, offset);
}

async function playDownloadedBody(
    body: AudioBody, volume: number, onError: (error: Error) => void, loadController: AbortController, offset: number
): Promise<PlaybackAudio> {
    const directory = resolve(process.env.REMOTE_MUSIC_CACHE_DIRECTORY?.trim() || 'data/remote-music-cache');
    const part = resolve(directory, `${randomUUID()}.part`);
    const complete = `${part}.audio`;
    const timeoutError = new Error('遠端音檔下載逾時（15 秒沒有接收資料）。');
    let idleTimer: NodeJS.Timeout | undefined;
    const progress = () => {
        if (idleTimer) idleTimer.refresh();
        else idleTimer = setTimeout(() => loadController.abort(timeoutError), 15_000).unref();
    };
    try {
        await mkdir(directory, { recursive: true });
        progress();
        const input = Readable.fromWeb(body);
        input.on('data', progress);
        await pipeline(input, createWriteStream(part, { flags: 'wx' }), { signal: loadController.signal });
        clearTimeout(idleTimer); idleTimer = undefined;
        if (loadController.signal.aborted) throw new Error('下載已取消。');
        await rename(part, complete);
        const audio = createLocalAudio(complete, volume, onError, offset);
        return { resource: audio.resource, dispose() { audio.dispose(); void rm(complete, { force: true }); } };
    } catch (error) {
        loadController.abort();
        await Promise.all([rm(part, { force: true }), rm(complete, { force: true })]);
        throw loadController.signal.reason === timeoutError ? timeoutError : error;
    } finally { clearTimeout(idleTimer); }
}
