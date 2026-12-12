import type { MusicTrack, PlaybackOperationContext, PlayerCommand, PlayerSnapshot, VoiceContext } from '../../../dist/features/music/api.js';
import type { PlaylistEntry } from '../integrations/music.js';

export interface MusicControlPort {
  voiceContexts(userId: string): VoiceContext[] | Promise<VoiceContext[]>;
  snapshot(userId: string, guildId: string): PlayerSnapshot | Promise<PlayerSnapshot>;
  execute(userId: string, guildId: string, command: PlayerCommand, context: PlaybackOperationContext): Promise<PlayerSnapshot>;
  subscribe(listener: (guildId: string) => void): () => void;
}
export type PlaylistResolver = (entries: PlaylistEntry[], signal: AbortSignal) => Promise<{ tracks: MusicTrack[]; unavailable: unknown[] }>;
