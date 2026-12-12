import { spawn } from 'node:child_process';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as voice from '@discordjs/voice';
import ffmpegPath from 'ffmpeg-static';
import prism from 'prism-media';

export const FRAME_MS = 20;
const RATE = 48_000;
const CHANNELS = 2;
const FRAME_SAMPLES = RATE * FRAME_MS / 1000;
const FRAME_BYTES = FRAME_SAMPLES * CHANNELS * 2;

export interface PlaybackAudio {
    resource: voice.AudioResource;
    remoteStream?: { readonly lastInputAt: number };
    dispose(): void;
}

interface StreamInput {
    source: Readable;
    controller: AbortController;
    bufferSeconds: number;
    describeFailure(error: Error): Error;
}

// Hold the jitter buffer *before* gain. One large write would encode several seconds
// synchronously with the old volume, even after the listener moved the slider.
function pcmFrames(seconds: number) {
    const startFrames = Math.ceil(seconds * 1000 / FRAME_MS);
    let pending: Buffer[] | undefined = startFrames ? [] : undefined;
    let remainder = Buffer.alloc(0);
    return new Transform({
        readableObjectMode: true,
        readableHighWaterMark: Math.max(startFrames, 2),
        transform(chunk: Buffer, _encoding, done) {
            const data = remainder.length ? Buffer.concat([remainder, chunk]) : chunk;
            let start = 0;
            while (start + FRAME_BYTES <= data.length) {
                const frame = data.subarray(start, start + FRAME_BYTES);
                start += FRAME_BYTES;
                if (!pending) this.push(frame);
                else {
                    pending.push(frame);
                    if (pending.length === startFrames) {
                        for (const part of pending) this.push(part);
                        pending = undefined;
                    }
                }
            }
            remainder = Buffer.from(data.subarray(start));
            done();
        },
        flush(done) {
            if (pending) for (const part of pending) this.push(part);
            if (remainder.length) {
                const frame = Buffer.alloc(FRAME_BYTES);
                remainder.copy(frame);
                this.push(frame);
            }
            done();
        },
    });
}

function createResource(source: Readable, volume: number, bufferSeconds: number) {
    const gainOptions = { type: 's16le' as const, volume: volume / 100, highWaterMark: FRAME_BYTES };
    const opusOptions = {
        rate: RATE, channels: CHANNELS, frameSize: FRAME_SAMPLES,
        writableHighWaterMark: FRAME_BYTES, readableHighWaterMark: 2,
    };
    const gain = new prism.VolumeTransformer(gainOptions);
    const encoder = new prism.opus.Encoder(opusOptions);
    return new voice.AudioResource([], [source, pcmFrames(bufferSeconds), gain, encoder], null, 5);
}

export function decodeAudio(input: string | StreamInput, volume: number, onError: (error: Error) => void, offset: number): PlaybackAudio {
    const executable = ffmpegPath as unknown as string | null;
    if (!executable) throw new Error('此平台沒有可用的 FFmpeg。');
    const sourceArgs = typeof input === 'string'
        ? ['-ss', String(offset), '-i', input]
        : ['-i', 'pipe:0', '-ss', String(offset)];
    const child = spawn(executable, [
        '-nostdin', '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'file,pipe',
        ...sourceArgs, '-vn', '-f', 's16le', '-ar', String(RATE), '-ac', String(CHANNELS), 'pipe:1'
    ], { stdio: 'pipe' });
    let disposed = false;
    let failed = false;
    function fail(error: Error) {
        if (disposed || failed) return;
        failed = true;
        onError(error);
    }
    let stderr = '';
    child.stderr.on('data', data => { stderr = (stderr + String(data)).slice(-1000); });
    child.on('error', fail);
    child.on('close', code => {
        if (code !== 0) fail(new Error(`FFmpeg exited ${code}: ${stderr}`));
    });
    let resource: voice.AudioResource;
    try {
        resource = createResource(child.stdout, volume, typeof input === 'string' ? 0 : input.bufferSeconds);
    } catch (error) {
        disposed = true;
        child.kill('SIGKILL');
        throw error;
    }
    if (typeof input === 'string') child.stdin.end();
    else {
        void pipeline(input.source, child.stdin).catch(error => {
            fail(input.describeFailure(error instanceof Error ? error : new Error(String(error))));
        });
    }
    return {
        resource,
        dispose() {
            if (disposed) return;
            disposed = true;
            if (typeof input !== 'string') input.controller.abort();
            resource.playStream.destroy();
            child.stdin.destroy();
            child.stdout.destroy();
            child.stderr.destroy();
            child.kill('SIGKILL');
        },
    };
}
