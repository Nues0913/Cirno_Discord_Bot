import { createHash } from 'node:crypto';
import { ReadableStream } from 'node:stream/web';
import type { RemoteTrack } from '../library/remoteLibrary.js';
import { openAudioTransfer, type AudioTransfer } from './remoteTransfer.js';

type Bytes = AudioTransfer['bytes'];
export type AudioBody = ReadableStream<Uint8Array>;

async function readHeader(bytes: Bytes): Promise<Buffer> {
    const parts: Uint8Array[] = [];
    let size = 0;
    while (size < 10) {
        const chunk = await bytes.next();
        if (chunk.done) break;
        parts.push(chunk.value);
        size += chunk.value.length;
    }
    return Buffer.concat(parts, size);
}

function id3End(head: Buffer): number {
    if (head.length < 10 || head.toString('latin1', 0, 3) !== 'ID3' || head[3] < 2 || head[3] > 4) return 0;
    const size = head.subarray(6, 10);
    if (size.some(byte => byte >= 128)) return 0;
    const footer = head[3] === 4 && (head[5] & 0x10) !== 0 ? 10 : 0;
    return 10 + size.reduce((sum, byte) => sum * 128 + byte, 0) + footer;
}

async function finishTag(bytes: Bytes, remaining: number, hashBytes: (chunk: Uint8Array) => void) {
    try {
        while (remaining > 0) {
            const chunk = await bytes.next();
            if (chunk.done) throw new Error('MP3 標籤傳輸不完整。');
            const part = chunk.value.subarray(0, remaining);
            hashBytes(part);
            remaining -= part.length;
        }
    } finally { await bytes.return(); }
}

/** Deliver audio while the other request hashes the tag. Keep at most 1 MiB
 * of early audio to replay into the same digest in original file order. */
async function* verifyTail(tail: Bytes, tag: Promise<void>, hashBytes: (chunk: Uint8Array) => void,
    controller: AbortController): Bytes {
    let tagComplete = false;
    const checked = tag.then(() => { tagComplete = true; }, error => { controller.abort(error); });
    const pending: Uint8Array[] = [];
    let buffered = 0;
    function flush() {
        for (const chunk of pending) hashBytes(chunk);
        pending.length = 0;
        buffered = 0;
    }
    try {
        for await (const chunk of tail) {
            controller.signal.throwIfAborted();
            if (!tagComplete && buffered + chunk.length <= 1024 * 1024) {
                pending.push(chunk);
                buffered += chunk.length;
            } else {
                if (!tagComplete) await checked;
                controller.signal.throwIfAborted();
                if (buffered) flush();
                hashBytes(chunk);
            }
            yield chunk;
        }
        await checked;
        controller.signal.throwIfAborted();
        flush();
    } finally {
        if (!tagComplete) controller.abort();
        await checked;
    }
}

export async function openVerifiedAudio(track: RemoteTrack, controller: AbortController,
    options: { streaming?: boolean; progress?: (bytes: number) => void } = {}): Promise<AudioBody> {
    const { bytes, openTail } = await openAudioTransfer(track, controller, !!options.streaming);
    const hash = createHash('sha256');
    let count = 0;
    const hashBytes = (chunk: Uint8Array) => {
        hash.update(chunk);
        count += chunk.length;
        options.progress?.(count);
    };

    async function* payload(): Bytes {
        try {
            let tail: Bytes | undefined;
            if (options.streaming && openTail && track.mimeType.split(';')[0].trim().toLowerCase() === 'audio/mpeg') {
                const head = await readHeader(bytes);
                const end = id3End(head);
                hashBytes(head);
                if (end >= 128 * 1024 && end > head.length && end < track.byteSize) {
                    // This request is an optimization. The original, verified response is still available.
                    try { tail = await openTail(end); }
                    catch { controller.signal.throwIfAborted(); }
                }
                if (tail) yield* verifyTail(tail, finishTag(bytes, end - head.length, hashBytes), hashBytes, controller);
                else yield head;
            }
            if (!tail) {
                for await (const chunk of bytes) {
                    hashBytes(chunk);
                    yield chunk;
                }
            }
            if (count !== track.byteSize) throw new Error('遠端音檔傳輸不完整。');
            if (hash.digest('hex') !== track.sha256.toLowerCase()) throw new Error('遠端音檔雜湊驗證失敗。');
        } finally { await bytes.return(); }
    }

    return ReadableStream.from(payload());
}
