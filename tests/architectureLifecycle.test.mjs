import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, copyFile, writeFile, rm, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Collection, Events, REST, Routes } from 'discord.js';
import { MusicPlayer } from '../dist/features/music/playback/player.js';
import { loadCommands, registerGlobalCommands } from '../dist/app/commandLoader.js';
import { registerReload } from '../dist/app/reload.js';
import { JsonEssayRepository } from '../dist/features/copyessay/repository.js';
import { browsers, BrowserRegistry } from '../dist/features/music/presentation/browserState.js';

test('initializing twice registers one listener; shutdown removes it and permits reinitialization', () => {
    const client = new EventEmitter(); const player = new MusicPlayer();
    player.initialize(client); player.initialize(client);
    assert.equal(client.listenerCount(Events.VoiceStateUpdate), 1);
    player.shutdown(); assert.equal(client.listenerCount(Events.VoiceStateUpdate), 0);
    player.initialize(client); assert.equal(client.listenerCount(Events.VoiceStateUpdate), 1);
    player.shutdown();
});
test('startup and !reload upsert only Cirno commands and reload refreshes the local handlers', async t => {
    const config = { token: 'fixture', clientId: '123456789', testerId: 'tester' };
    const client = new EventEmitter();
    client.commands = new Collection();
    const foreignCommand = { name: 'status', description: 'LLM status' };
    const remoteCommands = new Map([['status', foreignCommand]]);
    const post = t.mock.method(REST.prototype, 'post', async (route, { body }) => {
        assert.equal(route, Routes.applicationCommands(config.clientId));
        assert.equal(typeof body.name, 'string');
        remoteCommands.set(body.name, body);
    });
    for (const method of ['put', 'patch', 'delete']) {
        t.mock.method(REST.prototype, method, async () => assert.fail(`Unexpected REST ${method}`));
    }
    const definitions = await loadCommands(client);
    assert.deepEqual(definitions.map(command => command.name).sort(),
        ['copyessay', 'copymanager', 'music', 'ping', 'playlist', 'pong']);
    await registerGlobalCommands(config.token, config.clientId, definitions);
    assert.deepEqual(post.mock.calls.map(call => call.arguments[1].body), definitions);
    assert.equal(remoteCommands.get('status'), foreignCommand);

    const execute = client.commands.get('music').execute;
    browsers.set('old', { expires: Date.now() + 10000 });
    t.after(() => browsers.clear());
    t.after(registerReload(client, config));
    const [reload] = client.listeners(Events.MessageCreate);
    const reply = t.mock.fn(async () => {});
    await reload({ content: '!reload', author: { id: config.testerId, tag: 'tester' }, reply });

    assert.deepEqual(reply.mock.calls.map(call => call.arguments[0]), ['6 Commands reloaded successfully.']);
    assert.deepEqual(post.mock.calls.map(call => call.arguments[1].body), [...definitions, ...definitions]);
    assert.equal(remoteCommands.size, definitions.length + 1);
    assert.equal(remoteCommands.get('status'), foreignCommand);
    assert.notEqual(client.commands.get('music').execute, execute);
    assert.equal(browsers.get('old'), undefined);
    assert.equal(client.commands.get('copymanager').handleInteraction instanceof Function, true);
});
test('browser reads at capacity do not evict a valid selection; a new selection evicts the oldest', () => {
    const registry = new BrowserRegistry();
    for (let i = 0; i < 1000; i++) registry.set(String(i), { expires: Date.now() + 10000 });
    assert.ok(registry.get('0'));
    registry.set('1000', { expires: Date.now() + 10000 });
    assert.equal(registry.get('0'), undefined); assert.ok(registry.get('1'));
});
test('concurrent JSON mutations preserve both writes and a failed mutation does not block later writes', async t => {
    const root = await mkdtemp(join(tmpdir(), 'essay-repository-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const path = join(root, 'essays.json'); const repository = new JsonEssayRepository(path);
    await Promise.all(['one', 'two'].map(title => repository.mutate(essays => essays.push({ title }))));
    assert.deepEqual((await repository.readAll()).map(e => e.title), ['one', 'two']);
    await assert.rejects(repository.mutate(() => { throw new Error('invalid edit'); }), /invalid edit/);
    await repository.mutate(essays => essays.push({ title: 'three' }));
    assert.equal(JSON.parse(await readFile(path, 'utf8')).length, 3);
    assert.deepEqual(await readdir(root), ['essays.json']);
});

test('reorganized essay feature reads the existing root data file and preserves IDs when appending', async t => {
    const root = await mkdtemp(join(tmpdir(), 'essay-existing-data-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const feature = join(root, 'dist/features/copyessay');
    await mkdir(feature, { recursive: true }); await mkdir(join(root, 'data'));
    await writeFile(join(root, 'package.json'), '{"type":"module"}');
    const existing = { id: 99, title: 'existing', content: 'legacy content', created_at: '2020-01-01' };
    await writeFile(join(root, 'data/copyessay.json'), JSON.stringify([existing]));
    for (const filename of ['model.js', 'repository.js', 'search.js', 'store.js']) {
        await copyFile(new URL(`../dist/features/copyessay/${filename}`, import.meta.url), join(feature, filename));
    }
    const store = await import(pathToFileURL(join(feature, 'store.js')).href);
    assert.deepEqual(await store.getById(99), existing);
    assert.equal((await store.add('new', 'new content')).id, 100);
    const persisted = JSON.parse(await readFile(join(root, 'data/copyessay.json'), 'utf8'));
    assert.deepEqual(persisted[0], existing); assert.equal(persisted.length, 2);
});
