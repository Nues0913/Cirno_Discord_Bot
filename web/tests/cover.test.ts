import test from 'node:test';
import assert from 'node:assert/strict';
import { apiFixture, SONG } from './apiFixture.js';

const OTHER = '44444444-4444-4444-8444-444444444444';
const BAD = '55555555-5555-4555-8555-555555555555';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

test('cover body may outlast the header timeout while bytes are arriving', async () => {
  const fixture = await apiFixture({ fetch: async (_input, init) => {
    let sent = 0;
    return new Response(new ReadableStream({
      async pull(controller) {
        await new Promise(resolve => setTimeout(resolve, 40));
        init?.signal?.throwIfAborted();
        controller.enqueue(PNG.subarray(sent, sent + 2));
        sent += 2;
        if (sent >= PNG.length) controller.close();
      },
    }), { headers: { 'content-type': 'image/png' } });
  } });
  try {
    const result = await fixture.app.inject({ method: 'GET', url: `/web/api/songs/${SONG}/cover`, headers: fixture.headers });
    assert.equal(result.statusCode, 200);
    assert.deepEqual(result.rawPayload, PNG);
  } finally { await fixture.close(); }
});

function coverServer() {
  const calls: Array<{ path: string; ifNoneMatch: string | null; auth: string | null }> = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    calls.push({ path: url.pathname, ifNoneMatch: headers.get('if-none-match'), auth: headers.get('authorization') });
    await new Promise(resolve => setTimeout(resolve, 5));
    if (url.pathname === `/v1/songs/${SONG}/cover`) {
      if (headers.get('if-none-match') === '"sha"') return new Response(null, { status: 304, headers: { etag: '"sha"' } });
      return new Response(PNG, { headers: { 'content-type': 'image/png', etag: '"sha"', 'content-length': String(PNG.length) } });
    }
    if (url.pathname === `/v1/songs/${BAD}/cover`) return new Response('<svg onload=alert(1)>', { headers: { 'content-type': 'image/svg+xml' } });
    return Response.json({ error: 'not found' }, { status: 404 });
  };
  return { calls, fetch };
}

test('cover proxy requires a session, forwards the image and answers browser revalidation', async () => {
  const upstream = coverServer();
  const fixture = await apiFixture({ fetch: upstream.fetch });
  try {
    const anonymous = await fixture.app.inject({ method: 'GET', url: `/web/api/songs/${SONG}/cover` });
    assert.equal(anonymous.statusCode, 401);
    assert.equal(upstream.calls.length, 0, 'no upstream call without a session');

    const first = await fixture.app.inject({ method: 'GET', url: `/web/api/songs/${SONG}/cover`, headers: { cookie: fixture.headers.cookie } });
    assert.equal(first.statusCode, 200);
    assert.equal(first.headers['content-type'], 'image/png');
    assert.equal(first.headers.etag, '"sha"');
    assert.equal(first.headers['cache-control'], 'private, max-age=86400');
    assert.equal(first.headers['x-content-type-options'], 'nosniff');
    assert.deepEqual(first.rawPayload, PNG);
    assert.equal(upstream.calls[0]?.auth, 'Bearer server-only-secret', 'the server token stays server-side');

    const revalidate = await fixture.app.inject({ method: 'GET', url: `/web/api/songs/${SONG}/cover`, headers: { cookie: fixture.headers.cookie, 'if-none-match': '"sha"' } });
    assert.equal(revalidate.statusCode, 304);
    assert.equal(upstream.calls.length, 1, 'fresh cache entries do not call music_server again');

    const bad = await fixture.app.inject({ method: 'GET', url: '/web/api/songs/not-a-uuid/cover', headers: { cookie: fixture.headers.cookie } });
    assert.equal(bad.statusCode, 400);
  } finally { await fixture.close(); }
});

test('missing or non-raster covers become a cached 404 and parallel requests are coalesced', async () => {
  const upstream = coverServer();
  const fixture = await apiFixture({ fetch: upstream.fetch });
  try {
    const get = (id: string) => fixture.app.inject({ method: 'GET', url: `/web/api/songs/${id}/cover`, headers: { cookie: fixture.headers.cookie } });
    const [a, b, c] = await Promise.all([get(OTHER), get(OTHER), get(OTHER)]);
    for (const response of [a, b, c]) {
      assert.equal(response.statusCode, 404);
      assert.equal(response.headers['cache-control'], 'private, max-age=600');
    }
    assert.equal(upstream.calls.filter(call => call.path.includes(OTHER)).length, 1, 'concurrent requests share one upstream call');
    assert.equal((await get(OTHER)).statusCode, 404);
    assert.equal(upstream.calls.filter(call => call.path.includes(OTHER)).length, 1, 'the missing result is cached');

    const svg = await get(BAD);
    assert.equal(svg.statusCode, 404, 'SVG or other active content is never forwarded');
    assert.doesNotMatch(svg.body, /onload/);
  } finally { await fixture.close(); }
});
