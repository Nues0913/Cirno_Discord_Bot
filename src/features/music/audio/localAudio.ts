import { decodeAudio } from './decoder.js';

export function createLocalAudio(path: string, volume: number, onError: (error: Error) => void, offset = 0) {
    return decodeAudio(path, volume, onError, offset);
}
