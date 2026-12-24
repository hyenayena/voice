import type {Command, CommandContext, StyledBlock} from '../../../src/api.js';
import {VOICE_BYTES_PER_SECOND} from './config.js';
import {commandError, line, printStyled, sanitizeText, span} from './deps/core.js';
import type {Models} from './models.js';
import type {Side, VoiceService} from './service.js';
import {voiceTab, type Settings} from './settings.js';

export type VoiceRuntime = {service: VoiceService; models: Models; settings: Settings};

const NAMES = {local: 'local', gemini: 'Gemini'} as const;
const mb = (bytes: number): string => `${Math.max(1, Math.round(bytes / 1e6))} MB`;
const failed = (err: unknown): Error => commandError('failed', sanitizeText(err instanceof Error ? err.message : 'failed', 200));

const row = (label: string, s: Side): StyledBlock =>
	line(span(label.padEnd(13), {tone: 'muted'}), `${NAMES[s.provider]} `, s.ready ? span('ready', {tone: 'ok'}) : span(sanitizeText(s.problem ?? 'not ready', 200), {tone: 'warn'}));

async function status(rt: VoiceRuntime, ctx: CommandContext): Promise<void> {
	const [s, prefs, missing] = await Promise.all([rt.service.status(), rt.settings.load(), rt.models.missing()]);
	const size = missing.reduce((n, f) => n + f.size, 0);
	printStyled(ctx, [
		row('Recognition', s.hear),
		row('Speaking', s.speak),
		line(span('Voices'.padEnd(13), {tone: 'muted'}), `local ${prefs.localVoice}, Gemini ${prefs.geminiVoice}`),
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

export function createVoiceCommand(rt: VoiceRuntime): Command {
	return {
		name: 'voice',
		description: 'Speech to text and text to speech for other modules, such as the pin',
		usage: 'voice <subcommand>',
		args: [{name: 'subcommand', description: 'What to do; see the subcommands'}],
		// Runs in the background service: the speech process is there, one for every window and pin.
		service: true,
		agent: 'safe',
		settings: voiceTab(rt.settings),
		subcommands: [
			{name: 'status', usage: 'voice status', description: 'The chosen providers and whether they are ready', agent: 'safe'},
			{
				name: 'setup',
				usage: 'voice setup',
				description: 'Download the models of local speech (about 740 MB, from Hugging Face)',
				agent: 'confirm',
				notes: ['Each file is pinned to one revision and checked by its SHA-256. Needed once; Gemini does not need it.'],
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
				case 'test':
					return check(rt, ctx, rest);
				default:
					throw commandError('usage', `Unknown subcommand "${sanitizeText(sub ?? '', 32)}". Usage: voice status|setup|test`);
			}
		},
	};
}
