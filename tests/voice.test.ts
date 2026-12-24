import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp, readdir, readFile, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import type {CredentialAccount, Credentials, PluginHost} from '../../../src/api.js';
import {geminiKey} from '../src/credentials.js';
import {checkCommandDocs} from '../src/deps/core.js';
import {VoiceError, type Engine} from '../src/engine.js';
import {GeminiEngine, wav} from '../src/gemini.js';
import plugin from '../src/index.js';
import {LocalEngine} from '../src/local.js';
import {noopLog} from '../src/log.js';
import {Models, type ModelFile} from '../src/models.js';
import {voiceService} from '../src/public.js';
import {VoiceService} from '../src/service.js';
import {Settings} from '../src/settings.js';
import {speakable} from '../src/speakable.js';
import {SpokenText} from '../src/spoken.js';
import {Worker} from '../src/worker.js';

const temp = (): Promise<string> => mkdtemp(path.join(os.tmpdir(), 'voice-'));
const command = {file: process.execPath, args: [fileURLToPath(new URL('fixtures/worker.mjs', import.meta.url))], env: {}};
const all = async (parts: AsyncIterable<Buffer>): Promise<string> => {
	const out: Buffer[] = [];
	for await (const p of parts) out.push(p);
	return Buffer.concat(out).toString();
};

test('Markdown is read as prose', () => {
	assert.equal(speakable('## Готово\n- **Тести** пройшли, див. [звіт](https://x.y/z)\n- `npm test`'), 'Готово. Тести пройшли, див. звіт. npm test.');
	assert.equal(speakable('Ось код:\n```ts\nconst a = 1;\n```\nУсе 👍'), 'Ось код: Усе.');
	assert.equal(speakable('| a | b |\n|---|---|\n| 1 | 2 |'), 'a, b. 1, 2.');
	assert.equal(speakable('```\nx\n```\n---\n'), '');
});

test('a text being written is given out by whole sentences and lines, without code', () => {
	const s = new SpokenText();
	const got: string[] = [];
	const md = 'Привіт! Я запустила тести. Версія 1.5 готова:\n```sh\nrm. x\n```\n1. Перше. Друге `a. b` слово\nКінець';
	for (const ch of md) got.push(...s.push(ch));
	got.push(...s.end());
	assert.deepEqual(got.slice(0, 3), ['Привіт!', 'Я запустила тести.', 'Версія 1.5 готова:']);
	assert.equal(got.join(' ').includes('rm'), false);
	assert.equal(got.at(-1), 'Кінець.');
	assert.ok(got.join(' ').includes('Друге a. b слово.'));
	assert.deepEqual(s.end(), []);
});

test('the worker answers in turn, survives a crash and drops an aborted request', async () => {
	const w = new Worker(command, noopLog);
	const parts: string[] = [];
	const [, heard] = await Promise.all([
		w.run({op: 'tts', text: 'one two', voice: 'Siren'}, {onAudio: p => parts.push(p.toString().trim())}),
		w.run({op: 'stt'}, {payload: Buffer.alloc(300_000)}),
	]);
	assert.deepEqual(parts, ['one', 'two']);
	assert.equal(heard, '300000 bytes');
	await assert.rejects(w.run({op: 'tts', text: 'refuse', voice: 'Siren'}), /failed/);
	assert.equal(w.running, true);
	await assert.rejects(w.run({op: 'tts', text: 'crash', voice: 'Siren'}), /stopped/);
	assert.equal(await w.run({op: 'stt'}, {payload: Buffer.alloc(4)}), '4 bytes');
	const gone = new AbortController();
	const p = w.run({op: 'stt'}, {payload: Buffer.alloc(2), signal: gone.signal});
	gone.abort();
	await assert.rejects(p);
	assert.equal(await w.run({op: 'stt'}, {payload: Buffer.alloc(6)}), '6 bytes');
	const last = w.run({op: 'stt'}, {payload: Buffer.alloc(2)});
	w.dispose();
	await assert.rejects(last, /unloaded/);
	await assert.rejects(w.run({op: 'stt'}), /unloaded/);
});

test('a worker that cannot start fails its requests', async () => {
	const w = new Worker({file: '/nonexistent/python', args: [], env: {}}, noopLog);
	await assert.rejects(w.run({op: 'stt'}, {payload: Buffer.alloc(2)}), /stopped/);
	w.dispose();
});

test('a model file is kept only when whole and with its checksum', async () => {
	const dir = await temp();
	const body = Buffer.from('a model');
	const file: ModelFile = {path: 'm/a.bin', url: 'https://models.test/a', size: body.length, sha256: createHash('sha256').update(body).digest('hex')};
	let served = Buffer.from('a modex');
	const models = new Models(dir, [file], async () => new Response(new Uint8Array(served)));
	assert.deepEqual(await models.missing(), [file]);
	await assert.rejects(models.download(file), /checksum/);
	assert.deepEqual(await readdir(path.join(dir, 'm')), []);
	served = Buffer.from('a model and more');
	await assert.rejects(models.download(file), /checksum/);
	served = body;
	await models.download(file);
	assert.deepEqual(await models.missing(), []);
	assert.equal(await readFile(path.join(dir, 'm/a.bin'), 'utf8'), 'a model');
});

test('local speech says what it lacks, then works', async () => {
	const dir = await temp();
	const file: ModelFile = {path: 'a.bin', url: 'https://models.test/a', size: 1, sha256: ''};
	let packages = false;
	const e = new LocalEngine(new Models(dir, [file]), noopLog, {command, probe: async () => packages});
	assert.match((await e.problem()) ?? '', /new image/);
	packages = true;
	assert.match((await e.problem()) ?? '', /voice setup/);
	await writeFile(path.join(dir, 'a.bin'), 'x');
	assert.equal(await e.problem(), undefined);
	assert.equal(await all(e.speak('a b', 'Siren')), 'a\n      b\n      ');
	for await (const _ of e.speak('a b c', 'Siren')) break;
	assert.equal(await e.hear(Buffer.alloc(8)), '8 bytes');
	await assert.rejects(all(e.speak('refuse', 'Siren')));
	e.dispose();
});

const account = (name: string, more: Partial<CredentialAccount> = {}): CredentialAccount => ({name, kind: 'gemini-key', fields: {}, secrets: ['key'], disabled: false, missing: [], ...more});
const credentials = (over: Partial<Credentials>): Credentials => ({available: () => true, list: async () => [], read: async () => undefined, ...over}) as Credentials;

test('the Gemini key: none, not granted, and the first usable one', async () => {
	await assert.rejects(geminiKey(undefined, noopLog), /account add/);
	await assert.rejects(geminiKey(credentials({}), noopLog), /account add/);
	await assert.rejects(geminiKey(credentials({list: () => Promise.reject(Object.assign(new Error('no'), {code: 'CREDENTIAL_ACCESS'}))}), noopLog), /account grant voice/);
	const c = credentials({list: async () => [account('off', {disabled: true}), account('g')], read: async name => `key-of-${name}`});
	assert.equal(await geminiKey(c, noopLog), 'key-of-g');
});

test('Gemini hears a recording and streams speech; its key goes only in the header', async () => {
	const sent: {url: string; init: RequestInit}[] = [];
	const pcm = Buffer.from([1, 2, 3, 4, 5, 6]);
	const sse = [
		{event_type: 'step.start', step: {type: 'model_output'}},
		{event_type: 'step.delta', delta: {type: 'audio', data: pcm.subarray(0, 3).toString('base64')}},
		{event_type: 'step.delta', delta: {type: 'audio', data: pcm.subarray(3).toString('base64')}},
	].map(e => `event: ${e.event_type}\ndata: ${JSON.stringify(e)}\n\n`);
	const e = new GeminiEngine(
		async () => 'the-key',
		async (url, init) => {
			sent.push({url, init});
			const body = JSON.parse(String(init.body)) as {stream?: boolean};
			if (body.stream) return new Response([...sse, 'data: [DONE]\n\n'].join(''));
			return Response.json({steps: [{type: 'thought'}, {type: 'model_output', content: [{type: 'text', text: ' Привіт '}]}]});
		},
	);
	assert.equal(await e.hear(pcm), 'Привіт');
	const got: Buffer[] = [];
	for await (const p of e.speak('Привіт', 'Kore')) got.push(p);
	assert.deepEqual(Buffer.concat(got), pcm);
	assert.ok(got.every(p => p.length % 2 === 0));
	for (const s of sent) {
		assert.equal(s.url.includes('the-key') || String(s.init.body).includes('the-key'), false);
		assert.equal((s.init.headers as Record<string, string>)['x-goog-api-key'], 'the-key');
		assert.equal((JSON.parse(String(s.init.body)) as {store: boolean}).store, false);
	}
	const audio = (JSON.parse(String(sent[0]?.init.body)) as {input: {data: string}[]}).input[0]?.data ?? '';
	assert.deepEqual(Buffer.from(audio, 'base64'), wav(pcm));
});

test('Gemini\'s failures are told in words', async () => {
	const on = (res: () => Promise<Response>): GeminiEngine => new GeminiEngine(async () => 'k', res);
	await assert.rejects(on(async () => new Response('', {status: 403})).hear(Buffer.alloc(2)), /refused the key/);
	await assert.rejects(on(async () => new Response('', {status: 429})).hear(Buffer.alloc(2)), /limit/);
	await assert.rejects(on(() => Promise.reject(new Error('dns'))).hear(Buffer.alloc(2)), /cannot be reached/);
	await assert.rejects(on(async () => new Response('html')).hear(Buffer.alloc(2)), /not understood/);
	await assert.rejects(all(on(async () => new Response('data: {"event_type":"error"}\n')).speak('a', 'Kore')), /halfway/);
	await assert.rejects(all(on(async () => new Response('')).speak('a', 'Kore')), /no speech/);
	assert.match((await new GeminiEngine(() => Promise.reject(new VoiceError('no key'))).problem()) ?? '', /no key/);
});

function fakeEngine(name: string, calls: string[], problem?: string): Engine {
	return {
		problem: async () => problem,
		hear: async () => {
			calls.push(`${name} hear`);
			if (name === 'local') throw new VoiceError('broken');
			return 'text';
		},
		async *speak(text, voice) {
			calls.push(`${name} speak ${voice}`);
			yield Buffer.from(text);
		},
		warm: what => calls.push(`${name} warm ${what}`),
	};
}

test('the chosen provider serves each side; a failing local one never falls back to Gemini', async () => {
	const settings = new Settings(await temp(), noopLog);
	const calls: string[] = [];
	const s = new VoiceService({local: fakeEngine('local', calls), gemini: fakeEngine('gemini', calls)}, settings, noopLog);
	assert.deepEqual(await s.status(), {hear: {provider: 'local', ready: true}, speak: {provider: 'local', ready: true}});
	await assert.rejects(s.transcribe(Buffer.alloc(4)), /broken/);
	assert.equal(await all(s.speak('hi')), 'hi');
	assert.deepEqual(calls, ['local hear', 'local speak Siren']);
	await settings.set('hear', 'gemini');
	await settings.set('localVoice', 'Boyd');
	calls.length = 0;
	assert.equal(await s.transcribe(Buffer.alloc(4)), 'text');
	await all(s.speak('hi'));
	await s.warm();
	assert.deepEqual(calls, ['gemini hear', 'local speak Boyd', 'gemini warm hear', 'local warm speak']);
	assert.equal(await all(s.speak('…')), '');
	await assert.rejects(s.transcribe(Buffer.alloc(3)), /16-bit/);
	await assert.rejects(s.transcribe(Buffer.alloc(32_000 * 121)), /120 seconds/);
	const broken = new VoiceService({local: fakeEngine('local', calls, 'no models'), gemini: fakeEngine('gemini', calls)}, new Settings(await temp(), noopLog), noopLog);
	await assert.rejects(broken.transcribe(Buffer.alloc(4)), /no models/);
	assert.equal((await broken.status()).speak.problem, 'no models');
});

test('settings refuse an unknown value and read a broken file as the defaults', async () => {
	const dir = await temp();
	const settings = new Settings(dir, noopLog);
	await assert.rejects(settings.set('speak', 'other'), /Unknown option/);
	await writeFile(path.join(dir, 'voice.json'), '{"hear":"gemini","speak":7}');
	assert.deepEqual(await settings.load(), {hear: 'gemini', speak: 'local', localVoice: 'Siren', geminiVoice: 'Kore'});
	await writeFile(path.join(dir, 'voice.json'), 'null');
	assert.equal((await settings.load()).hear, 'local');
});

test('the plugin gives other modules the service until it is disposed', async () => {
	const off: (() => void)[] = [];
	const host = {dataDir: await temp(), log: noopLog, onDispose: (f: () => void) => off.push(f)} as unknown as PluginHost;
	const [cmd] = await plugin(host);
	assert.ok(cmd?.service && cmd.settings);
	assert.deepEqual(checkCommandDocs(cmd), []);
	const out: string[] = [];
	await cmd.run([], {print: t => out.push(t), clear() {}, exit() {}});
	assert.match(out.join('\n'), /Recognition\s+local/);
	assert.ok(voiceService());
	for (const f of off) f();
	assert.equal(voiceService(), undefined);
});
