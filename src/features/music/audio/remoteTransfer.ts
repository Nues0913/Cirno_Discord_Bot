import { setTimeout as delay } from 'node:timers/promises';
import { openRemoteAudio, TemporaryAudioError, type RemoteTrack } from '../library/remoteLibrary.js';

type Bytes = AsyncGenerator<Uint8Array, void>;
export interface AudioTransfer {
    bytes: Bytes;
    openTail?: (offset: number) => Promise<Bytes | undefined>;
}

function identityEncoding(response: Response): boolean {
    return (response.headers.get('content-encoding') ?? 'identity').toLowerCase() === 'identity';
}

function validate(response: Response, expectedLength: number, partial = false): void {
    const type = response.headers.get('content-type')?.split(';')[0]?.trim();
    if (type && !type.startsWith('audio/') && !['video/webm', 'application/ogg', 'application/octet-stream'].includes(type)) {
        throw new Error('遠端服務未回傳音檔。');
    }
    if (!identityEncoding(response)) {
        // Fetch decodes a full response. Its wire length and offsets refer to compressed bytes.
        if (partial) throw new Error('無法續傳壓縮的音檔。');
        return;
    }
    const length = response.headers.get('content-length');
    if (length !== null && Number(length) !== expectedLength) throw new Error('遠端音檔大小與曲庫資料不一致。');
}

function interrupted(error: unknown): boolean {
    if (error instanceof TemporaryAudioError) return true;
    if (!(error instanceof Error)) return false;
    const code = (error.cause as NodeJS.ErrnoException | undefined)?.code ?? (error as NodeJS.ErrnoException).code;
    return ['UND_ERR_SOCKET', 'ECONNRESET', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
        'UND_ERR_BODY_TIMEOUT', 'UND_ERR_RES_CONTENT_LENGTH_MISMATCH', 'ERR_STREAM_PREMATURE_CLOSE'].includes(code ?? '');
}

async function* readBody(response: Response, idleMs: number, earlyResume: boolean): Bytes {
    const reader = response.body!.getReader();
    let stalled = false;
    let received = false;
    const cancel = () => {
        stalled = true;
        void reader.cancel().catch(() => {});
    };
    try {
        while (true) {
            // Only time a pending read. The decoder can backpressure the network during a pause.
            // Start the first reconnect while the default three-second PCM buffer still has audio.
            // Keep a longer allowance for first bytes and subsequent attempts on a slow origin.
            const deadline = earlyResume && received ? 2_000 : idleMs;
            const idle = deadline ? setTimeout(cancel, deadline).unref() : undefined;
            let chunk;
            try { chunk = await reader.read(); }
            finally { clearTimeout(idle); }
            if (stalled) {
                throw Object.assign(new Error(`遠端音檔連續 ${deadline / 1000} 秒沒有接收資料。`), { code: 'ETIMEDOUT' });
            }
            if (chunk.done) return;
            received = true;
            yield chunk.value;
        }
    } finally {
        // The original request can be released early after hashing the ID3 prefix.
        await reader.cancel().catch(() => {});
        reader.releaseLock();
    }
}

async function waitForOrigin(error: unknown, signal: AbortSignal) {
    if (error instanceof TemporaryAudioError) await delay(error.retryMs, undefined, { signal });
}

/** A cursor always counts original file bytes yielded, independent of decoder backpressure. */
export async function openAudioTransfer(track: RemoteTrack, controller: AbortController, streaming: boolean): Promise<AudioTransfer> {
    let first: Response;
    try { first = await openRemoteAudio(track.id, controller); }
    catch (error) {
        controller.signal.throwIfAborted();
        if (!interrupted(error)) throw error;
        await waitForOrigin(error, controller.signal);
        first = await openRemoteAudio(track.id, controller);
    }
    try { validate(first, track.byteSize); }
    catch (error) { await first.body!.cancel(); throw error; }
    const tag = first.headers.get('etag');
    const ifRange = tag?.startsWith('"') ? tag : undefined;
    const canRange = identityEncoding(first) && (!!ifRange || first.headers.get('accept-ranges')?.toLowerCase() === 'bytes');

    async function rangeAt(offset: number, optional = false) {
        const response = await openRemoteAudio(track.id, controller, { start: offset, ifRange, optional });
        try {
            // An origin may ignore Range or If-Range and send the entire file.
            if (response.status === 200) { await response.body!.cancel(); return undefined; }
            if (response.headers.get('content-range') !== `bytes ${offset}-${track.byteSize - 1}/${track.byteSize}` ||
                (ifRange && response.headers.get('etag') !== ifRange)) {
                throw new Error('遠端音檔續傳範圍或版本不一致。');
            }
            validate(response, track.byteSize - offset, true);
            return response;
        } catch (error) { await response.body!.cancel(); throw error; }
    }

    const idleMs = streaming ? (canRange ? 8_000 : 20_000) : 0;
    async function* read(response: Response, offset: number): Bytes {
        for (let attempt = 0; ; attempt++) {
            controller.signal.throwIfAborted();
            let failure: unknown;
            try {
                if (attempt > 0) {
                    const next = await rangeAt(offset);
                    if (!next) throw new Error('遠端服務未接受音檔續傳範圍。');
                    response = next;
                }
                for await (const chunk of readBody(response, idleMs, streaming && canRange && attempt === 0)) {
                    controller.signal.throwIfAborted();
                    offset += chunk.length;
                    if (offset > track.byteSize) throw new Error('遠端音檔超過預期大小。');
                    yield chunk;
                }
            } catch (error) {
                controller.signal.throwIfAborted();
                if (!interrupted(error)) throw error;
                failure = error;
            }
            controller.signal.throwIfAborted();
            // A connection can close immediately after the last byte. Still require the full hash upstream.
            if (offset === track.byteSize) return;
            if (!canRange || attempt >= 2) throw failure ?? new Error('遠端音檔傳輸不完整。');
            await waitForOrigin(failure, controller.signal);
        }
    }

    async function openTail(offset: number) {
        const response = await rangeAt(offset, true);
        return response && read(response, offset);
    }
    return { bytes: read(first, 0), openTail: canRange ? openTail : undefined };
}
