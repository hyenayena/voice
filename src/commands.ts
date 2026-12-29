import type {Command, CommandContext, StyledBlock} from '../../../src/api.js';
import {LIMITS, PROVIDERS, VOICE_BYTES_PER_SECOND, type ProviderId} from './config.js';
import {commandError, line, printStyled, sanitizeText, span} from './deps/core.js';
import {AUTO_VOICE, VOICE_ID, type ElevenLabsEngine} from './elevenlabs.js';
import type {Files} from './deps/files.js';
import {VoiceError} from './engine.js';
import {wav} from './gemini.js';
import type {Models} from './models.js';
import type {Side, VoiceService} from './service.js';
import {voiceTab, type Settings} from './settings.js';
import {splitSpeech, splitText, toPcm} from './sound.js';

export type VoiceRuntime = {service: VoiceService; models: Models; settings: Settings; elevenlabs: Pick<ElevenLabsEngine, 'voices' | 'picked'>; /** Where recordings are kept and taken from; undefined without the files module. */ files: () => Promise<Files | undefined>};

const NAMES = {local: 'local', gemini: 'Gemini', elevenlabs: 'ElevenLabs'} as const;
const mb = (bytes: number): string => `${Math.max(1, Math.round(bytes / 1e6))} MB`;
const failed = (err: unknown): Error => commandError('failed', sanitizeText(err instanceof VoiceError && err.detail ? err.detail : err instanceof Error ? err.message : 'failed', 600));

const row = (label: string, s: Side): StyledBlock =>
	line(span(label.padEnd(13), {tone: 'muted'}), `${NAMES[s.provider]} `, s.ready ? span('ready', {tone: 'ok'}) : span(sanitizeText(s.problem ?? 'not ready', 200), {tone: 'warn'}));

/** The last request of a side, when it failed. */
const lastRow = (s: Side): StyledBlock[] => (s.last ? [line(span(''.padEnd(13)), span(`last time: ${sanitizeText(s.last, 600)}`, {tone: 'warn'}))] : []);

async function status(rt: VoiceRuntime, ctx: CommandContext): Promise<void> {
	const [s, prefs, missing] = await Promise.all([rt.service.status(), rt.settings.load(), rt.models.missing()]);
	const size = missing.reduce((n, f) => n + f.size, 0);
	printStyled(ctx, [
		row('Recognition', s.hear),
		...lastRow(s.hear),
		row('Speaking', s.speak),
		...lastRow(s.speak),
		line(span('Voices'.padEnd(13), {tone: 'muted'}), `local ${prefs.localVoice}, Gemini ${prefs.geminiVoice}, ElevenLabs ${prefs.elevenlabsVoice}`),
		line(span('Local models'.padEnd(13), {tone: 'muted'}), missing.length === 0 ? 'downloaded' : `${mb(size)} to download: voice setup`),
		line(span('The provider and the voices are chosen in the settings, tab Voice', {tone: 'muted'})),
	]);
}

let downloading = false;

async function setup(rt: VoiceRuntime, ctx: CommandContext): Promise<void> {
	if (downloading) throw commandError('failed', 'The models are being downloaded already');
	downloading = true;
	try {
		const missing = await rt.models.missing();
		for (const [i, f] of missing.entries()) {
			ctx.print(`${i + 1}/${missing.length} ${f.path}, ${mb(f.size)}…`);
			await rt.models.download(f, ctx.signal);
		}
		ctx.print(missing.length === 0 ? 'The speech models are here already' : '✓ The speech models are downloaded and checked');
	} catch (err) {
		throw failed(err);
	} finally {
		downloading = false;
	}
	const s = await rt.service.status();
	for (const side of [s.hear, s.speak]) if (side.provider === 'local' && side.problem) return ctx.print(side.problem);
}

/** The voices of the user's ElevenLabs account, or the choice of one of them. */
async function voices(rt: VoiceRuntime, ctx: CommandContext, chosen: string | undefined): Promise<void> {
	if (chosen !== undefined && chosen !== AUTO_VOICE && !VOICE_ID.test(chosen)) throw commandError('usage', 'A voice is given by its id, see voice voices; "auto" picks one');
	if (chosen === AUTO_VOICE) {
		await rt.settings.set('elevenlabsVoice', AUTO_VOICE);
		return ctx.print('✓ ElevenLabs speaks with the first voice of voice voices that your plan allows');
	}
	const all = await rt.elevenlabs.voices(ctx.signal).catch(err => {
		throw failed(err);
	});
	if (chosen !== undefined) {
		const voice = all.find(v => v.id === chosen);
		if (!voice) throw commandError('failed', 'The ElevenLabs account has no such voice; add it to My Voices there first');
		await rt.settings.set('elevenlabsVoice', chosen);
		return ctx.print(`✓ ElevenLabs speaks with ${sanitizeText(voice.name, 60)}`);
	}
	if (all.length === 0) return ctx.print('The ElevenLabs account has no voices: add one in My Voices there');
	const {elevenlabsVoice} = await rt.settings.load();
	const used = elevenlabsVoice === AUTO_VOICE ? (rt.elevenlabs.picked ?? all[0]?.id) : elevenlabsVoice;
	printStyled(ctx, [
		...all.map(v =>
			line(v.id === used ? span('● ', {tone: 'ok'}) : '  ', `${v.id}  ${sanitizeText(v.name, 60)}`, span(`${v.ukrainian ? '  Ukrainian' : ''}${v.library ? '  Voice Library: needs a paid plan' : ''}${v.category === 'premade' ? '  leaves ElevenLabs on 31 December 2026' : ''}`, {tone: 'muted'})),
		),
		line(span('Choose one: voice voices <id>, or voice voices auto', {tone: 'muted'})),
	]);
}

/** Says a phrase and recognises it: shows that both ways work, without a microphone. */
async function check(rt: VoiceRuntime, ctx: CommandContext, words: string[]): Promise<void> {
	const text = words.join(' ').trim() || 'Привіт! Я тебе чую, а ти мене?';
	const signal = ctx.signal ? {signal: ctx.signal} : {};
	try {
		let from = Date.now();
		const parts: Buffer[] = [];
		for await (const pcm of rt.service.speak(text, signal)) parts.push(pcm);
		const speech = Buffer.concat(parts);
		ctx.print(`Said   ${sanitizeText(text, 300)} (${(speech.length / VOICE_BYTES_PER_SECOND).toFixed(1)} s of speech in ${Date.now() - from} ms)`);
		from = Date.now();
		const heard = await rt.service.transcribe(speech, signal);
		ctx.print(`Heard  ${sanitizeText(heard, 300) || '(nothing)'} (${Date.now() - from} ms)`);
	} catch (err) {
		throw failed(err);
	}
}

const SAY = 'voice say <text> [--file <file>] [--with <provider>]';
const HEAR = 'voice hear <file> [--with <provider>]';

function readArgs(args: readonly string[], line: string, flags: readonly string[]): {words: string[]; file?: string; provider?: ProviderId} {
	const words: string[] = [];
	const values: Record<string, string> = {};
	for (let i = 0; i < args.length; i++) {
		const a = args[i]!;
		if (a === '--') {
			words.push(...args.slice(i + 1));
			break;
		}
		if (!a.startsWith('--')) words.push(a);
		else {
			const value = args[++i];
			if (!flags.includes(a) || !value || a in values) throw commandError('usage', `Usage: ${line}`);
			values[a] = value;
		}
	}
	const provider = values['--with'];
	if (provider !== undefined && !(PROVIDERS as readonly string[]).includes(provider)) throw commandError('usage', `A provider is one of ${PROVIDERS.join(', ')}`);
	return {words, ...(values['--file'] && {file: values['--file']}), ...(provider && {provider: provider as ProviderId})};
}

const filesOf = async (rt: VoiceRuntime): Promise<Files> => {
	const files = await rt.files();
	if (!files) throw commandError('failed', 'Recordings are kept by the files module; install it: mod install files');
	return files;
};

/** Speech as a file any chat may take, from words or from a text file. */
async function say(rt: VoiceRuntime, ctx: CommandContext, args: string[]): Promise<void> {
	const o = readArgs(args, SAY, ['--file', '--with']);
	if ((o.file === undefined) === (o.words.length === 0)) throw commandError('usage', `Usage: ${SAY}. Give the words or a text file, not both`);
	const files = await filesOf(rt);
	try {
		const text = o.file === undefined ? o.words.join(' ') : (await files.readShared(o.file, files.readPlain)).bytes.toString('utf8');
		if (text.includes('\0')) throw new VoiceError(`${o.file} is no text`);
		if (text.length > LIMITS.fileChars) throw new VoiceError(`At most ${LIMITS.fileChars} characters are read into one file`);
		const parts: Buffer[] = [];
		for (const part of splitText(text)) for await (const pcm of rt.service.speak(part, {...(ctx.signal && {signal: ctx.signal}), ...(o.provider && {provider: o.provider})})) parts.push(pcm);
		const pcm = Buffer.concat(parts);
		if (pcm.length === 0) throw new VoiceError('There is nothing to say in it');
		const f = await files.sharedFiles().put(wav(pcm), 'speech.wav', 'voice');
		ctx.print(`${f.id}  ${f.name}  ${(pcm.length / VOICE_BYTES_PER_SECOND).toFixed(1)} s of speech  ${f.path}`);
	} catch (err) {
		throw failed(err);
	}
}

/** The words of a recording among the files. */
async function hear(rt: VoiceRuntime, ctx: CommandContext, args: string[]): Promise<void> {
	const o = readArgs(args, HEAR, ['--with']);
	if (o.words.length !== 1) throw commandError('usage', `Usage: ${HEAR}`);
	const files = await filesOf(rt);
	try {
		const pcm = await toPcm((await files.readShared(o.words[0]!, files.readPlain)).bytes, ctx.signal);
		if (pcm.length > LIMITS.fileSeconds * VOICE_BYTES_PER_SECOND) throw new VoiceError(`A recording is at most ${LIMITS.fileSeconds / 60} minutes long`);
		const heard: string[] = [];
		for (const part of splitSpeech(pcm)) heard.push(await rt.service.transcribe(part, {...(ctx.signal && {signal: ctx.signal}), ...(o.provider && {provider: o.provider})}));
		ctx.print(sanitizeText(heard.filter(Boolean).join('\n'), 60_000) || '(nothing was heard)');
	} catch (err) {
		throw failed(err);
	}
}

export function createVoiceCommand(rt: VoiceRuntime): Command {
	return {
		name: 'voice',
		description: 'Speech to text and text to speech, for chats of any model and for other modules',
		usage: 'voice <subcommand>',
		args: [{name: 'subcommand', description: 'What to do; see the subcommands'}],
		// Runs in the background service: the speech process is there, one for every window and pin.
		service: true,
		agent: 'safe',
		settings: voiceTab(rt.settings),
		subcommands: [
			{name: 'status', usage: 'voice status', description: 'The chosen providers and whether they are ready', agent: 'safe'},
			{
				name: 'say',
				usage: SAY,
				description: 'Reads a text aloud into a WAV file among the files (files list)',
				agent: 'confirm',
				args: [{name: 'text', description: 'What to say, without Markdown', optional: true, repeatable: true}],
				options: [{name: '--file', value: '<file>', description: 'A text among the files instead: f1'}, {name: '--with', value: '<provider>', description: `${PROVIDERS.join(', ')} (default: the one in the settings)`}],
			},
			{
				name: 'hear',
				usage: HEAR,
				description: 'The words of a recording among the files',
				agent: 'confirm',
				args: [{name: 'file', description: 'Its id: f1 (files put <path> gives one)'}],
				options: [{name: '--with', value: '<provider>', description: `${PROVIDERS.join(', ')} (default: the one in the settings)`}],
				notes: ['16-bit WAV; other formats when ffmpeg is on the server'],
			},
			{
				name: 'setup',
				usage: 'voice setup',
				description: 'Download the models of local speech (about 740 MB, from Hugging Face)',
				agent: 'confirm',
				notes: ['Each file is pinned to one revision and checked by its SHA-256. Needed once; Gemini and ElevenLabs do not need it.'],
			},
			{
				name: 'voices',
				usage: 'voice voices [voice]',
				description: 'The voices of your ElevenLabs account, or the one to speak with',
				agent: 'confirm',
				args: [{name: 'voice', description: 'Its id in the list; auto: the first of the list that your plan allows, Ukrainian ones before others', optional: true}],
			},
			{
				name: 'test',
				usage: 'voice test [text]',
				description: 'Say a phrase and recognise it again, with the chosen providers',
				agent: 'confirm',
				args: [{name: 'text', description: 'What to say (default: a short Ukrainian phrase)', optional: true, repeatable: true}],
			},
		],
		run: async (args, ctx) => {
			const [sub, ...rest] = args;
			switch (sub ?? 'status') {
				case 'status':
					return status(rt, ctx);
				case 'setup':
					return setup(rt, ctx);
				case 'say':
					return say(rt, ctx, rest);
				case 'hear':
					return hear(rt, ctx, rest);
				case 'voices':
					return voices(rt, ctx, rest[0]);
				case 'test':
					return check(rt, ctx, rest);
				default:
					throw commandError('usage', `Unknown subcommand "${sanitizeText(sub ?? '', 32)}". Usage: voice status|say|hear|setup|voices|test`);
			}
		},
	};
}
