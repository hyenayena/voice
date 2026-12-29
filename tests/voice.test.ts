import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp, readdir, readFile, writeFile} from 'node:fs/promises';
import {createServer, type IncomingMessage, type ServerResponse} from 'node:http';
import type {AddressInfo} from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {test, type TestContext} from 'node:test';
import {fileURLToPath} from 'node:url';
import type {CredentialAccount, Credentials, PluginHost} from '../../../src/api.js';
import {createVoiceCommand, type VoiceRuntime} from '../src/commands.js';
import {providerKey} from '../src/credentials.js';
import {checkCommandDocs} from '../src/deps/core.js';
import {ElevenLabsEngine} from '../src/elevenlabs.js';
import {VoiceError, type Engine} from '../src/engine.js';
import {GeminiEngine, wav} from '../src/gemini.js';
import {readWav, splitSpeech, splitText, toPcm} from '../src/sound.js';
import plugin from '../src/index.js';
import {LocalEngine} from '../src/local.js';
import {noopLog} from '../src/deps/host.js';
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
	const e = new LocalEngine(new Models(dir, [file]), noopLog, command);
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
	await assert.rejects(providerKey('gemini', undefined, noopLog), /account add/);
	await assert.rejects(providerKey('gemini', credentials({}), noopLog), /account add/);
	await assert.rejects(providerKey('gemini', credentials({list: () => Promise.reject(Object.assign(new Error('no'), {code: 'CREDENTIAL_ACCESS'}))}), noopLog), /account grant voice/);
	const c = credentials({list: async () => [account('off', {disabled: true}), account('g')], read: async name => `key-of-${name}`});
	assert.equal(await providerKey('gemini', c, noopLog), 'key-of-g');
	const kinds: unknown[] = [];
	const none = credentials({list: async kind => (kinds.push(kind), [])});
	await assert.rejects(providerKey('elevenlabs', none, noopLog), /ElevenLabs needs an API key: account add <name> --kind elevenlabs-key/);
	assert.deepEqual(kinds, ['elevenlabs-key']);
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
	const s = new VoiceService({local: fakeEngine('local', calls), gemini: fakeEngine('gemini', calls), elevenlabs: fakeEngine('elevenlabs', calls)}, settings, noopLog);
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
	const broken = new VoiceService({local: fakeEngine('local', calls, 'no models'), gemini: fakeEngine('gemini', calls), elevenlabs: fakeEngine('elevenlabs', calls)}, new Settings(await temp(), noopLog), noopLog);
	await assert.rejects(broken.transcribe(Buffer.alloc(4)), /no models/);
	assert.equal((await broken.status()).speak.problem, 'no models');
});

test('settings refuse an unknown value and read a broken file as the defaults', async () => {
	const dir = await temp();
	const settings = new Settings(dir, noopLog);
	await assert.rejects(settings.set('speak', 'other'), /Unknown option/);
	await writeFile(path.join(dir, 'voice.json'), '{"hear":"gemini","speak":7}');
	assert.deepEqual(await settings.load(), {hear: 'gemini', speak: 'local', localVoice: 'Siren', geminiVoice: 'Kore', elevenlabsVoice: 'auto'});
	await writeFile(path.join(dir, 'voice.json'), 'null');
	assert.equal((await settings.load()).hear, 'local');
});

/** A server that answers as ElevenLabs' documentation says; the engine's requests to ElevenLabs go to it. */
async function elevenLabs(t: TestContext, answer: (req: IncomingMessage, body: Buffer, res: ServerResponse) => void) {
	const server = createServer(async (req, res) => {
		const parts: Buffer[] = [];
		for await (const p of req) parts.push(p as Buffer);
		answer(req, Buffer.concat(parts), res);
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	const {port} = server.address() as AddressInfo;
	return (key = 'the-key') => new ElevenLabsEngine(async () => key, (url, init) => fetch(url.replace('https://api.elevenlabs.io', `http://127.0.0.1:${port}`), init));
}

const VOICES = {
	has_more: false,
	voices: [
		{voice_id: 'premadeVoice1', name: 'Old', category: 'premade', labels: {language: 'en'}},
		{voice_id: 'englishVoice1', name: 'Own', category: 'generated', labels: {}},
		{voice_id: 'ukrainian0001', name: 'Леся', category: 'professional', verified_languages: [{language: 'uk'}]},
		{voice_id: '../evil', name: 'Bad'},
	],
};

test('ElevenLabs hears a recording and streams speech with a Ukrainian voice of the account; its key goes only in the header', async t => {
	const seen: {url: string; body: string}[] = [];
	const make = await elevenLabs(t, (req, body, res) => {
		assert.equal(req.headers['xi-api-key'], 'the-key');
		seen.push({url: req.url ?? '', body: body.toString('latin1')});
		if (req.url?.startsWith('/v2/voices')) return void res.end(JSON.stringify(VOICES));
		if (req.url === '/v1/speech-to-text') return void res.end(JSON.stringify({language_code: 'ukr', text: ' Привіт ', words: []}));
		res.write(Buffer.from([1, 2, 3]));
		setTimeout(() => res.end(Buffer.from([4, 5, 6])), 30);
	});
	const e = make();
	assert.equal(await e.hear(Buffer.alloc(6400, 7)), 'Привіт');
	const form = seen[0]?.body ?? '';
	for (const part of ['name="model_id"\r\n\r\nscribe_v3', 'name="file_format"\r\n\r\npcm_s16le_16', 'name="tag_audio_events"\r\n\r\nfalse', '\x07'.repeat(6400)]) assert.ok(form.includes(part));
	assert.equal(await e.hear(Buffer.alloc(3000)), '');
	assert.equal(seen.length, 1);

	const got: Buffer[] = [];
	for await (const p of e.speak('Їжак', 'auto')) got.push(p);
	assert.deepEqual(Buffer.concat(got), Buffer.from([1, 2, 3, 4, 5, 6]));
	assert.ok(got.every(p => p.length % 2 === 0));
	await all(e.speak('Hello', 'auto'));
	await all(e.speak('Hello', 'englishVoice1'));
	assert.deepEqual(seen.slice(1).map(s => s.url), [
		'/v2/voices?page_size=100&include_total_count=false',
		'/v1/text-to-speech/ukrainian0001/stream?output_format=pcm_16000',
		'/v1/text-to-speech/ukrainian0001/stream?output_format=pcm_16000',
		'/v1/text-to-speech/englishVoice1/stream?output_format=pcm_16000',
	]);
	assert.deepEqual(JSON.parse(Buffer.from(seen[2]?.body ?? '', 'latin1').toString()), {text: 'Їжак', model_id: 'eleven_flash_v2_5', language_code: 'uk'});
	assert.deepEqual(JSON.parse(seen[3]?.body ?? ''), {text: 'Hello', model_id: 'eleven_flash_v2_5'});
	assert.deepEqual((await e.voices()).map(v => v.id), ['ukrainian0001', 'englishVoice1', 'premadeVoice1']);
	assert.equal(seen.some(s => s.url.includes('the-key') || s.body.includes('the-key')), false);
});

test('each refusal of ElevenLabs has its own short reason, and its own words in the detail without the key', async t => {
	let status = 0;
	let detail: unknown;
	const make = await elevenLabs(t, (_req, _body, res) => {
		res.statusCode = status;
		res.end(typeof detail === 'string' ? detail : JSON.stringify({detail}));
	});
	const library = 'Free users cannot use library voices via the API. Please upgrade your subscription to use this voice.';
	const noTts = 'The API key you used is missing the permission text_to_speech to execute this operation.';
	const quota = 'This request exceeds your quota of 131000. You have 132 credits remaining, while 200 credits are required for this request.';
	// The shapes of ElevenLabs' error page and of answers its users published.
	const cases: [number, unknown, RegExp, RegExp][] = [
		[401, {status: 'invalid_api_key', message: 'Invalid API key'}, /refused the key$/, /account secret .*401 invalid_api_key, "Invalid API key"/],
		[402, {type: 'payment_required', code: 'paid_plan_required', message: library, status: 'payment_required'}, /voice needs a paid plan$/, /voice voices.*402 paid_plan_required, "Free users/],
		[402, {status: 'payment_required', message: library}, /voice needs a paid plan$/, /free plan cannot use Voice Library/],
		[402, {type: 'payment_required', code: 'insufficient_credits', message: 'Your account does not have enough credits for this operation.'}, /^Not enough ElevenLabs credits$/, /app\/subscription/],
		[402, {type: 'payment_required', code: 'something_new', message: 'Pay'}, /asks for a payment$/, /credits or the plan.*402 something_new, "Pay"/],
		[401, {type: 'invalid_request', code: 'quota_exceeded', message: quota, status: 'quota_exceeded', request_id: '96d880fce45fefbca33c4d4a55756703'}, /^Not enough ElevenLabs credits$/, /132 credits remaining/],
		[401, {status: 'quota_exceeded', message: 'This request exceeds the quota of your API key.'}, /credit limit of the ElevenLabs key/, /developers\/api-keys/],
		[401, {status: 'missing_permissions', message: noTts}, /lacks the permission Text to Speech$/, /text_to_speech/],
		[403, {type: 'authorization_error', code: 'insufficient_permissions', message: 'No'}, /lacks the permission Text to Speech$/, /403/],
		[403, {type: 'authorization_error', code: 'subscription_required', message: 'No'}, /plan does not allow this$/, /app\/subscription/],
		[401, {status: 'detected_unusual_activity', message: 'Unusual activity detected.'}, /switched off the free plan/, /VPN/],
		[404, {type: 'not_found', code: 'voice_not_found', message: 'No'}, /no longer has this voice/, /voice voices/],
		[429, {type: 'rate_limit_error', code: 'concurrent_limit_exceeded', message: 'No'}, /try again/, /429/],
		[403, {status: 'output_format_not_allowed', message: 'Not for\u001b[31m the-key or sk_0123456789'}, /^ElevenLabs answered 403 output_format_not_allowed$/, /"Not for.* \[key\] or \[key\]"/],
		[503, 'html', /^ElevenLabs answered 503$/, /503/],
		[422, [{msg: 'No'}], /^ElevenLabs answered 422$/, /422/],
	];
	for (const [s, d, short, whole] of cases) {
		status = s;
		detail = d;
		await assert.rejects(all(make().speak('a', 'englishVoice1')), (err: Error) => {
			assert.ok(err instanceof VoiceError);
			assert.match(err.message, short);
			assert.ok(err.message.length <= 80, err.message);
			assert.match(err.detail ?? '', whole);
			assert.doesNotMatch(err.detail ?? '', /the-key|sk_0|\u001b/);
			return true;
		});
	}
	status = 401;
	detail = {status: 'missing_permissions', message: 'No'};
	await assert.rejects(make().hear(Buffer.alloc(6400)), /permission Speech to Text$/);
	await assert.rejects(all(make().speak('a', 'auto')), /permission Voices \(read\)$/);
	status = 200;
	detail = 'html';
	await assert.rejects(make().hear(Buffer.alloc(6400)), /not understood/);
	detail = '';
	await assert.rejects(all(make().speak('a', 'englishVoice1')), /no speech/);
	const cut = await elevenLabs(t, (_req, _body, res) => void res.write(Buffer.alloc(8), () => setTimeout(() => res.destroy(), 20)));
	await assert.rejects(all(cut().speak('a', 'englishVoice1')), /stopped halfway/);
	const off = new ElevenLabsEngine(async () => 'k', () => Promise.reject(new Error('dns')));
	await assert.rejects(off.hear(Buffer.alloc(6400)), /cannot be reached/);
	const stop = new AbortController();
	const hang = await elevenLabs(t, () => stop.abort());
	await assert.rejects(hang().hear(Buffer.alloc(6400), stop.signal), (err: Error) => !(err instanceof VoiceError));
});

test('without a chosen voice ElevenLabs speaks with the best one the plan allows, and says when there is none', async t => {
	const library = (id: string) => ({voice_id: id, name: id, category: 'professional', is_owner: false, sharing: {status: 'copied'}, verified_languages: [{language: 'uk'}]});
	let voices: unknown[] = [];
	let paid = false;
	const asked: string[] = [];
	const make = await elevenLabs(t, (req, _body, res) => {
		if (req.url?.startsWith('/v2/voices')) return void res.end(JSON.stringify({voices}));
		const id = /text-to-speech\/(\w+)/.exec(req.url ?? '')?.[1] ?? '';
		asked.push(id);
		if (paid || !id.startsWith('library')) return void res.end(Buffer.alloc(4));
		res.statusCode = 402;
		res.end(JSON.stringify({detail: {type: 'payment_required', code: 'paid_plan_required', message: 'Free users cannot use library voices via the API.', status: 'payment_required'}}));
	});
	const premade = {voice_id: 'premadeVoice1', name: 'Old', category: 'premade', is_owner: false};
	voices = [premade, library('libraryVoice1'), library('libraryVoice2'), {voice_id: 'ownVoice0001', name: 'Own', category: 'generated', is_owner: true}];
	const free = make();
	assert.equal(free.picked, undefined);
	await all(free.speak('Привіт', 'auto'));
	await all(free.speak('Привіт', 'auto'));
	assert.deepEqual(asked.splice(0), ['libraryVoice1', 'ownVoice0001', 'ownVoice0001']);
	assert.equal(free.picked, 'ownVoice0001');
	assert.deepEqual((await free.voices()).map(v => v.library), [true, true, false, false]);

	voices = [library('libraryVoice1'), premade];
	await all(make().speak('Привіт', 'auto'));
	assert.deepEqual(asked.splice(0), ['libraryVoice1', 'premadeVoice1']);

	voices = [library('libraryVoice1'), library('libraryVoice2')];
	const none = make();
	for (let i = 0; i < 2; i++) await assert.rejects(all(none.speak('Привіт', 'auto')), (err: Error) => err instanceof VoiceError && /No ElevenLabs voice works on this plan/.test(err.message) && /Voice Design/.test(err.detail ?? ''));
	assert.deepEqual(asked.splice(0), ['libraryVoice1', 'libraryVoice1']);
	// A voice the user chose is never swapped for another.
	await assert.rejects(all(make().speak('Привіт', 'libraryVoice2')), /needs a paid plan/);
	assert.deepEqual(asked.splice(0), ['libraryVoice2']);
	paid = true;
	await all(make().speak('Привіт', 'auto'));
	assert.deepEqual(asked, ['libraryVoice1']);
});

test('voice status tells why the last request failed, until one succeeds or the provider changes', async () => {
	const settings = new Settings(await temp(), noopLog);
	let fail = true;
	const cloud: Engine = {
		problem: async () => undefined,
		hear: async () => 'text',
		async *speak() {
			if (fail) throw new VoiceError('Short', 'The whole reason');
			yield Buffer.alloc(2);
		},
		warm: () => undefined,
	};
	const s = new VoiceService({local: fakeEngine('local', []), gemini: cloud, elevenlabs: cloud}, settings, noopLog);
	await settings.set('speak', 'elevenlabs');
	const cmd = createVoiceCommand({service: s, settings, models: {missing: async () => []}} as unknown as VoiceRuntime);
	const run = async (...args: string[]): Promise<string> => {
		const out: string[] = [];
		await cmd.run(args, {print: t => out.push(t), clear() {}, exit() {}});
		return out.join('\n');
	};
	assert.doesNotMatch(await run('status'), /last time/);
	await assert.rejects(run('test'), /The whole reason/);
	assert.match(await run('status'), /Speaking\s+ElevenLabs ready\s+last time: The whole reason/);
	await settings.set('speak', 'gemini');
	assert.doesNotMatch(await run('status'), /last time/);
	await settings.set('speak', 'elevenlabs');
	fail = false;
	await all(s.speak('hi'));
	assert.equal((await s.status()).speak.last, undefined);
});

test('Gemini hears and ElevenLabs speaks: the local engine is not even asked', async () => {
	const settings = new Settings(await temp(), noopLog);
	const calls: string[] = [];
	const never = (): never => assert.fail('the local engine was used');
	const local: Engine = {problem: never, hear: never, speak: never, warm: never};
	const s = new VoiceService({local, gemini: fakeEngine('gemini', calls), elevenlabs: fakeEngine('elevenlabs', calls)}, settings, noopLog);
	await settings.set('hear', 'gemini');
	await settings.set('speak', 'elevenlabs');
	assert.deepEqual(await s.status(), {hear: {provider: 'gemini', ready: true}, speak: {provider: 'elevenlabs', ready: true}});
	await s.warm();
	assert.equal(await s.transcribe(Buffer.alloc(4)), 'text');
	assert.equal(await all(s.speak('hi')), 'hi');
	await settings.set('elevenlabsVoice', 'ukrainian0001');
	await all(s.speak('hi'));
	assert.deepEqual(calls, ['gemini warm hear', 'elevenlabs warm speak', 'gemini hear', 'elevenlabs speak auto', 'elevenlabs speak ukrainian0001']);
	await assert.rejects(settings.set('elevenlabsVoice', '../x'), /Unknown option/);
});

test('voice voices lists the account\'s voices and keeps the chosen one', async () => {
	const settings = new Settings(await temp(), noopLog);
	const cmd = createVoiceCommand({settings, elevenlabs: {voices: async () => [{id: 'ukrainian0001', name: 'Леся', category: 'professional', ukrainian: true, library: true}]}} as unknown as VoiceRuntime);
	const out: string[] = [];
	const run = (...args: string[]) => cmd.run(args, {print: t => out.push(t), clear() {}, exit() {}});
	await run('voices');
	assert.match(out.join('\n'), /● ukrainian0001\s+Леся\s+Ukrainian\s+Voice Library: needs a paid plan/);
	await run('voices', 'ukrainian0001');
	assert.equal((await settings.load()).elevenlabsVoice, 'ukrainian0001');
	await assert.rejects(async () => run('voices', 'someoneElse1'), /no such voice/);
	await run('voices', 'auto');
	assert.equal((await settings.load()).elevenlabsVoice, 'auto');
});

test('a tone in stereo at 48 kHz becomes this module\'s audio; what is no WAV needs ffmpeg', async () => {
	const frames = 4800;
	const pcm = Buffer.alloc(frames * 4);
	for (let i = 0; i < frames; i++) for (const c of [0, 2]) pcm.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 200 * i) / 48_000)), i * 4 + c);
	const file = wav(pcm);
	file.writeUInt16LE(2, 22);
	file.writeUInt32LE(48_000, 24);
	const got = readWav(file)!;
	assert.equal(got.length, 1600 * 2);
	// A quarter of a period of 200 Hz.
	assert.ok(Math.abs(got.readInt16LE(20 * 2) - 8000) < 100);
	assert.equal(readWav(Buffer.from('OggS')), undefined);
	assert.equal(readWav(file.subarray(0, 40)), undefined);
	await assert.rejects(toPcm(Buffer.from('no sound'), undefined, '/nowhere/ffmpeg'), /Only 16-bit WAV/);
});

test('long speech is cut where it is quiet, long texts after a sentence, and nothing is lost', () => {
	const second = 32_000;
	const pcm = Buffer.alloc(second * 25, 0x20);
	pcm.fill(0, second * 8, second * 8.5);
	const parts = splitSpeech(pcm, 10);
	assert.deepEqual(Buffer.concat(parts), pcm);
	assert.ok(parts.every(p => p.length <= second * 10 && p.length % 2 === 0));
	assert.ok(parts[0]!.length > second * 8 && parts[0]!.length < second * 8.5);
	const text = 'One two three. '.repeat(20).trim();
	const cut = splitText(text, 50);
	assert.equal(cut.join(' '), text);
	assert.ok(cut.every(p => p.length <= 50 && p.endsWith('.')));
	assert.equal(splitText('x'.repeat(120), 50).join(''), 'x'.repeat(120));
});

test('say makes a file and hear reads one, with the provider that is named', async () => {
	const settings = new Settings(await temp(), noopLog);
	const calls: string[] = [];
	const s = new VoiceService({local: fakeEngine('local', calls), gemini: fakeEngine('gemini', calls), elevenlabs: fakeEngine('elevenlabs', calls)}, settings, noopLog);
	const kept = new Map<string, Buffer>([['f1', Buffer.from('From a file.')]]);
	const files = {
		sharedFiles: () => ({put: async (b: Buffer, name: string) => (kept.set('f2', b), {id: 'f2', name, path: `/s/${name}`, size: b.length})}),
		readShared: async (id: string) => {
			if (!kept.has(id)) throw new Error(`There is no file ${id}`);
			return {file: {id, name: id, path: id, size: 1}, bytes: kept.get(id)!};
		},
	};
	const command = (there: unknown) => createVoiceCommand({service: s, settings, files: async () => there} as unknown as VoiceRuntime);
	const run = async (args: string[], there: unknown = files): Promise<string> => {
		const out: string[] = [];
		await command(there).run(args, {print: t => out.push(t), clear() {}, exit() {}});
		return out.join('\n');
	};
	assert.match(await run(['say', 'hello', 'there', '--with', 'elevenlabs']), /^f2 {2}speech\.wav/);
	assert.equal(kept.get('f2')!.toString('latin1', 0, 4), 'RIFF');
	assert.equal(await run(['hear', 'f2', '--with', 'gemini']), 'text');
	await run(['say', '--file', 'f1']);
	assert.deepEqual(calls, ['elevenlabs speak auto', 'gemini hear', 'local speak Siren']);
	for (const bad of [['say'], ['say', 'x', '--file', 'f1'], ['say', 'x', '--with', 'nobody'], ['hear'], ['hear', 'f2', '--file', 'f1']]) await assert.rejects(run(bad), /Usage|A provider is/);
	await assert.rejects(run(['hear', 'f9']), /There is no file f9/);
	await assert.rejects(run(['say', 'x'], null), /mod install files/);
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
