import test from 'node:test';
import assert from 'node:assert/strict';
import { playlistMoves, matchesFilter, sortEntries, sortSongs } from '../../client/src/features/sorting';
import { createApiClient } from '../../client/src/api/client';
import { usePlaylists } from '../../client/src/features/playlists';
import type { Playlist, PlaylistEntry, Song } from '../../contracts/index';

const song = (id: string, title: string, artist: string | null, durationSeconds: number | null, updatedAt?: string): Song =>
  ({ id, title, artist, durationSeconds, mimeType: 'audio/mpeg', byteSize: 1, sha256: 'x', ...(updatedAt ? { updatedAt } : {}) });
const songs = [
  song('a', '夜に駆ける', 'YOASOBI', 261, '2026-01-02T00:00:00Z'),
  song('b', 'Bad Apple!!', null, 220, '2026-03-01T00:00:00Z'),
  song('c', 'apple pie', 'Zed', null),
  song('d', '10 Songs', 'Alpha', 30, '2026-02-01T00:00:00Z'),
  song('e', '2 Songs', 'Alpha', 90),
];
const ids = (list: Song[]) => list.map(item => item.id).join('');

test('catalog sorts are stable, numeric-aware and sink missing values', () => {
  assert.equal(ids(sortSongs(songs, 'default')), 'abcde');
  assert.equal(ids(sortSongs(songs, 'title-asc')).slice(0, 4), 'edcb', 'numbers compare numerically, case-insensitive');
  assert.equal(ids(sortSongs(songs, 'title-desc')).at(-1), 'e');
  assert.equal(ids(sortSongs(songs, 'artist-asc')), 'edacb', 'same artist falls back to title; missing artist last');
  assert.equal(ids(sortSongs(songs, 'duration-asc')), 'debac');
  assert.equal(ids(sortSongs(songs, 'duration-desc')), 'abedc', 'unknown duration stays last in both directions');
  assert.equal(ids(sortSongs(songs, 'recent')), 'bdace');
  assert.equal(ids(songs), 'abcde', 'source array is not mutated');
});

test('playlist sorts keep duplicates and use catalog durations; filter matches title or artist', () => {
  const entries: PlaylistEntry[] = [
    { entryId: '1', id: 'x', source: 'remote', title: 'Beta', artist: 'Q', browserPlayable: true },
    { entryId: '2', id: 'y', source: 'remote', title: 'alpha', browserPlayable: true },
    { entryId: '3', id: 'x', source: 'remote', title: 'Beta', artist: 'Q', browserPlayable: true },
  ];
  assert.deepEqual(sortEntries(entries, 'reverse').map(entry => entry.entryId), ['3', '2', '1']);
  assert.deepEqual(sortEntries(entries, 'title-asc').map(entry => entry.entryId), ['2', '1', '3']);
  assert.deepEqual(sortEntries(entries, 'duration-desc', new Map([['x', 10], ['y', 99]])).map(entry => entry.entryId), ['2', '1', '3']);
  assert.ok(matchesFilter(entries[0]!, 'q')); assert.ok(matchesFilter(entries[1]!, 'ALP')); assert.ok(!matchesFilter(entries[1]!, 'beta'));
});

test('reorder stores a target order with chained revisions and the fewest moves', async () => {
  let stored: Playlist = { id: 'list', ownerId: '1', name: 'L', revision: 1, entries: ['a', 'b', 'c', 'd'].map(id => ({ entryId: id, id, source: 'remote', title: id, browserPlayable: true })) };
  const moves: Array<[string, number, number]> = [];
  const client = createApiClient(async (url, init) => {
    if (init?.method === 'PATCH') {
      const body = JSON.parse(String(init.body)); const entryId = String(url).split('/').at(-1)!;
      assert.equal(body.revision, stored.revision, 'each move carries the latest revision');
      moves.push([entryId, body.position, body.revision]);
      const entries = stored.entries.filter(entry => entry.entryId !== entryId);
      entries.splice(body.position - 1, 0, stored.entries.find(entry => entry.entryId === entryId)!);
      stored = { ...stored, revision: stored.revision + 1, entries };
      return new Response(JSON.stringify(stored), { status: 200 });
    }
    return new Response(JSON.stringify({ items: [stored] }), { status: 200 });
  });
  const state = usePlaylists(client); state.selected.value = stored;
  assert.equal(await state.reorder(stored, ['d', 'a', 'b', 'c']), true);
  assert.deepEqual(stored.entries.map(entry => entry.entryId), ['d', 'a', 'b', 'c']);
  assert.equal(moves.length, 1, 'moving one entry to the front is a single request');
  assert.deepEqual(state.selected.value?.entries.map(entry => entry.entryId), ['d', 'a', 'b', 'c']);
  assert.equal(await state.reorder(stored, ['c', 'b', 'a', 'd']), true);
  assert.deepEqual(stored.entries.map(entry => entry.entryId), ['c', 'b', 'a', 'd']);
  assert.equal(state.progress.value, null); assert.equal(state.busy.value, false);
});

test('a rotation takes one PATCH, and every order of five entries uses the minimum number of moves', () => {
  const initial = ['a', 'b', 'c', 'd', 'e'];
  assert.deepEqual(playlistMoves(initial, ['b', 'c', 'd', 'e', 'a']), [{ entryId: 'a', position: 5 }]);
  assert.throws(() => playlistMoves(initial, ['a', 'a', 'c', 'd', 'e']), /已變更/);
  // Breadth-first traversal gives independent shortest paths for all 120 permutations.
  const distances = new Map([[initial.join(''), 0]]);
  for (const [order, count] of distances) {
    const actual = initial.slice();
    const moves = playlistMoves(actual, [...order]);
    assert.equal(moves.length, count);
    for (const { entryId, position } of moves) {
      actual.splice(actual.indexOf(entryId), 1);
      actual.splice(position - 1, 0, entryId);
    }
    assert.equal(actual.join(''), order);
    for (const id of initial) for (let position = 0; position < initial.length; position++) {
      const next = actual.filter(value => value !== id);
      next.splice(position, 0, id);
      const key = next.join('');
      if (!distances.has(key)) distances.set(key, count + 1);
    }
  }
  assert.equal(distances.size, 120);
});
