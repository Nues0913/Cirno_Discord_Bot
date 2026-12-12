import assert from 'node:assert/strict';
import test from 'node:test';
import { mediaBody } from '../server/catalog/mediaBody.js';
import { apiFixture, SONG } from './apiFixture.js';

function part(body: BodyInit, start: number, etag = '"v1"') {
  return new Response(body, { status: 206, headers: { 'content-type': 'audio/mpeg', etag,
    'content-length': String(8 - start), 'content-range': `bytes ${start}-7/10` } });
}

test('audio proxy resumes only the missing bytes of a partial browser request with If-Range', async () => {
  const ranges: Array<[string | null, string | null]> = [];
  const fixture = await apiFixture({ fetch: async (_input, init) => {
    const headers = new Headers(init?.headers);
    ranges.push([headers.get('range'), headers.get('if-range')]);
    return ranges.length === 1 ? part('cde', 2) : part('fgh', 5);
  } });
  try {
    const reply = await fixture.app.inject({ url: `/web/api/songs/${SONG}/audio`, headers: { ...fixture.headers, range: 'bytes=2-7' } });
    assert.equal(reply.statusCode, 206);
    assert.equal(reply.headers['content-range'], 'bytes 2-7/10');
    assert.equal(reply.headers['content-length'], '6');
    assert.equal(reply.body, 'cdefgh');
    assert.deepEqual(ranges, [['bytes=2-7', null], ['bytes=5-7', '"v1"']]);
  } finally { await fixture.close(); }
});

test('an idle transfer releases its stalled reader and continues from the full file byte position', async () => {
  let cancelled = false;
  const pending = new ReadableStream({ start(controller) { controller.enqueue(Buffer.from('cde')); },
    cancel() { cancelled = true; } });
  const timer = setTimeout(() => {}, 1000);
  try {
    const stream = mediaBody(part(pending, 2), async (range, etag) => {
      assert.ok(cancelled);
      assert.equal(range, 'bytes=5-7'); assert.equal(etag, '"v1"');
      return part('fgh', 5);
    }, new AbortController().signal, 25);
    assert.equal(Buffer.concat(await Array.fromAsync(stream)).toString(), 'cdefgh');
  } finally { clearTimeout(timer); }
});

test('browser stream rejects a changed version, wrong offset, ignored Range or repeated truncation', async () => {
  for (const reply of [part('fgh', 5, '"v2"'), part('efgh', 4), new Response('abcdefghij')]) {
    const stream = mediaBody(part('cde', 2), async () => reply, new AbortController().signal, 500);
    await assert.rejects(Array.fromAsync(stream), /範圍或版本不一致/);
  }
  for (const etag of ['"v1"', 'W/"v1"', '']) {
    let requests = 0;
    const stream = mediaBody(part('cde', 2, etag), async () => { requests++; return part('', 5); }, new AbortController().signal, 500);
    await assert.rejects(Array.fromAsync(stream), /中斷/);
    assert.equal(requests, etag === '"v1"' ? 2 : 0);
  }
});
