import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { fixtureWave, ownerA } from '../integration/music-server-fixture.mjs';
import { startWebsiteFixture } from '../integration/website-fixture.mjs';
import { controlledBot, productionClient } from './browser-fixture.mjs';

// A small range-capable origin lets the production player run without Docker or a Discord login.
async function testLibrary(t) {
  const audio = fixtureWave(20);
  for (let i = 44; i < audio.length; i += 2) audio.writeInt16LE(Math.round(1800 * Math.sin(i * Math.PI * 440 / 8000)), i);
  const songs = [
    ['海岸線', '晴空列車'], ['Afterglow', 'Blue Hour'], ['午後四時的風', '北岸'], ['Daydream', 'The Interval'],
    ['今夜，一起去看海', '深夜電台'], ['Winter Light', 'Paper Planes'], ['A very long song title for mobile overflow checks', 'Night Ferry'],
    ['想念的形狀', '晨星'], ['不眠城市', '十一月'], ['Slow Motion', 'Olive Tree'],
  ].map(([title, artist]) => ({ id: randomUUID(), title, artist, durationSeconds: 20, mimeType: 'audio/wav',
    sha256: createHash('sha256').update(audio).digest('hex'), byteSize: audio.length, updatedAt: new Date().toISOString() }));
  const lists = ['日常收藏', '深夜散步', '工作時聽'].map((name, index) => ({
    id: randomUUID(), name, revision: 1, ownerId: ownerA,
    entries: songs.slice(index, index + 4).map(({ id, title, artist }) => ({ entryId: randomUUID(), source: 'remote', id, title, artist })),
  }));
  const audioRequests = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url, base);
    const json = value => response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (url.pathname === '/v1/songs') return json({ items: songs, nextCursor: null });
    if (url.pathname === '/v1/playlists') return json({ items: lists });
    const list = lists.find(item => url.pathname === '/v1/playlists/' + item.id);
    if (list) return json(list);
    const song = songs.find(item => url.pathname === '/v1/songs/' + item.id);
    if (song) return json(song);
    if (!url.pathname.endsWith('/audio')) return response.writeHead(404).end();
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '');
    const start = Number(range?.[1] || 0), end = Number(range?.[2] || audio.length - 1);
    response.writeHead(range ? 206 : 200, { 'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes',
      'Content-Length': end + 1 - start, ETag: '"sample"',
      ...(range && { 'Content-Range': `bytes ${start}-${end}/${audio.length}` }) });
    audioRequests.push({ start, end, version: request.headers['if-range'] });
    if (audioRequests.length === 1 && start === 0 && end > 16_384) {
      response.write(audio.subarray(0, 16_384));
      setTimeout(() => response.destroy(), 50);
      return;
    }
    response.end(audio.subarray(start, end + 1));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${server.address().port}/`;
  for (const list of lists) for (const entry of list.entries) entry.library = base;
  return { base, songs, audioRequests };
}

test('production player shows live 0–500% on mobile and desktop, sends one Discord command per drag and applies Web Audio gain',
  { timeout: 50_000 }, async t => {
  const { base, songs, audioRequests } = await testLibrary(t);
  const bot = controlledBot();
  bot.setInVoice(true);
  const site = await startWebsiteFixture({ musicBase: base, bot, clientDist: productionClient });
  let browser;
  t.after(async () => { await browser?.close(); bot.close(); await site.close(); });
  await site.auth.createUser(ownerA);
  const password = await site.auth.resetPassword(ownerA);
  browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH || '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(() => {
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function (...args) { window.media = this; return play.apply(this, args); };
    const gain = AudioContext.prototype.createGain;
    AudioContext.prototype.createGain = function () { window.gain = gain.call(this); return window.gain; };
  });
  async function capture(name) {
    if (!process.env.BROWSER_REVIEW_DIR) return;
    await mkdir(process.env.BROWSER_REVIEW_DIR, { recursive: true });
    await page.screenshot({ path: join(process.env.BROWSER_REVIEW_DIR, name + '.png'), animations: 'disabled' });
  }
  const button = name => page.getByRole('button', { name, exact: true });
  const slider = page.getByRole('slider', { name: '音量' });
  const label = page.locator('.volume-value');
  const preview = async value => {
    await slider.evaluate((control, percent) => {
      control.value = String(percent);
      control.dispatchEvent(new Event('input', { bubbles: true }));
    }, value);
    assert.equal(await label.innerText(), value + '%');
    assert.equal(await slider.getAttribute('aria-valuetext'), value + '%');
  };
  const home = await page.goto(site.base + '/web/');
  assert.equal(home.headers()['cache-control'], 'no-cache');
  await page.getByLabel('密碼', { exact: true }).waitFor();
  await capture('login');
  await page.getByLabel('Discord 使用者 ID', { exact: true }).fill(ownerA);
  await page.getByLabel('密碼', { exact: true }).fill(password);
  await button('顯示密碼').click();
  assert.equal(await page.getByLabel('密碼', { exact: true }).getAttribute('type'), 'text');
  await button('隱藏密碼').click();
  await button('登入').click();
  await page.locator('.brand .brand-mark').first().waitFor();
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), 'dark');
  const play = button('播放 ' + songs[0].title);
  await play.click();
  await button('暫停').waitFor();
  await preview(100); await preview(300); await preview(500);
  const volumeCommands = () => bot.commands.filter(({ command }) => command.action === 'volume');
  assert.equal(volumeCommands().length, 0);
  const sent = page.waitForResponse(response => response.url().endsWith('/commands') && response.request().method() === 'POST');
  await slider.dispatchEvent('change');
  assert.equal((await sent).status(), 200);
  assert.deepEqual(volumeCommands().map(c => c.command.percent), [500]);
  assert.equal(bot.state.volume, 500);
  await button('播放 ' + songs[1].title).click();
  await page.locator('.queue-number').waitFor();
  if (process.env.BROWSER_REVIEW_DIR) {
    await page.mouse.move(0, 0);
    await page.locator('.toast').waitFor({ state: 'hidden' });
  }
  await capture('desktop');
  await button('切換待播佇列').click();
  for (const width of [1280, 1024, 851, 768, 641, 600, 440, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, 'page fits at ' + width);
    for (const control of [slider, label, button('暫停'), button('下一首'), button('切換待播佇列')]) {
      const rect = await control.boundingBox();
      assert.ok(rect && rect.width > 0 && rect.x >= 0 && rect.x + rect.width <= width && rect.y + rect.height <= 844,
        `${control} should fit at ${width}px: ${JSON.stringify(rect)}`);
    }
    assert.equal(await label.innerText(), '500%');
    assert.ok((await page.locator('.device-switch').boundingBox()).height < 57, 'device names should fit on one line at ' + width);
    assert.ok((await slider.boundingBox()).width > 41, 'volume can be dragged at ' + width);
    if (width === 320 || width === 390 || width === 768 || width === 1280) await capture('room-' + width);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  const select = page.getByRole('checkbox', { name: '選取 ' + songs[0].title });
  await select.check();
  await button('取消選取').click();
  assert.equal(await select.isChecked(), false);
  const menuButton = button(songs[0].title + ' 加入清單');
  await menuButton.click();
  const menu = page.getByRole('menu');
  await menu.waitFor();
  const menuBox = await menu.boundingBox();
  assert.ok(menuBox.x >= 0 && menuBox.y + menuBox.height <= (await page.locator('.player-bar').boundingBox()).y);
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  await button('此瀏覽器').click();
  await play.click();
  await page.waitForFunction(() => window.media?.currentTime > 1.25);
  assert.ok(audioRequests.some(request => request.start === 16_384 && request.version === '"sample"'),
    'the website resumed the interrupted audio without a new browser play()');
  assert.equal(await page.evaluate(() => window.media.error), null);
  for (const percent of [0, 100, 300, 500]) {
    await preview(percent);
    await page.waitForFunction(value => Math.abs(window.gain.gain.value - value / 100) < .01, percent);
    await slider.dispatchEvent('change');
  }
  assert.equal(volumeCommands().length, 1);
  await button('暫停').click();
  await page.waitForFunction(() => window.media.paused);
  await button('繼續播放').click();
  await page.waitForFunction(() => !window.media.paused);
  await button('切換待播佇列').click();
  if (process.env.BROWSER_REVIEW_DIR) await page.locator('.toast').waitFor({ state: 'hidden' });
  await capture('mobile-queue');
  await button('切換待播佇列').click();
  await button('停止播放').click();
  await page.getByRole('navigation', { name: '手機導覽' }).getByRole('button', { name: '清單', exact: true }).click();
  await page.locator('.playlist-card').first().click();
  await page.locator('.playlist-detail h2').waitFor();
  await capture('mobile-lists');
  await page.setViewportSize({ width: 1440, height: 900 });
  await capture('lists');
  await button('開啟帳號設定').click();
  await capture('settings');
  await button('登出這個音樂室').click();
  await page.getByRole('heading', { name: '登入音樂室' }).waitFor();
  await page.setViewportSize({ width: 375, height: 740 });
  await capture('mobile-login');
  await button('建立帳號').click();
  assert.equal(await page.locator('form input').count(), 1);
  assert.deepEqual(errors, []);
});
