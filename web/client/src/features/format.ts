export function formatTime(seconds?: number | null) {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return '—';
  const whole = Math.floor(seconds);
  const minutes = Math.floor(whole / 60);
  return `${minutes}:${String(whole % 60).padStart(2, '0')}`;
}

export const fallbackArtist = (artist?: string | null) => artist?.trim() || '未提供演出者';

/** Total runtime label such as「1 小時 12 分」; unknown durations are skipped. */
export function formatTotal(seconds: number) {
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} 分鐘`;
  return `${Math.floor(minutes / 60)} 小時 ${minutes % 60} 分`;
}

/** Deterministic hue so the same song or playlist always gets the same cover. */
export function coverHue(seed: string) {
  let hash = 2166136261;
  for (const char of seed) hash = Math.imul(hash ^ char.codePointAt(0)!, 16777619);
  return Math.abs(hash) % 360;
}

/** First meaningful glyph of a title, skipping brackets and punctuation. */
export function coverGlyph(title: string) {
  const match = title.match(/[\p{L}\p{N}]/u);
  return (match?.[0] ?? '♪').toLocaleUpperCase();
}

/** Embedded cover served by the website proxy; 404 means "use the generated cover". */
export const coverUrl = (songId: string) => `/web/api/songs/${encodeURIComponent(songId)}/cover`;
