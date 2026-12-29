import type {Logger} from '../../../src/api.js';
import {LIMITS, VOICE_BYTES_PER_SECOND, type ProviderId} from './config.js';
import {VoiceError, type Engine} from './engine.js';
import {DEFAULTS, voiceOf, type Settings, type VoicePrefs} from './settings.js';

export type Side = {provider: ProviderId; ready: boolean; /** Why not, in words for the user. */ problem?: string; /** The whole reason of the last request, when it failed. */ last?: string};
export type VoiceStatus = {hear: Side; speak: Side};

/** Speech for other modules, through the provider the user chose. A provider that fails is never swapped for another. */
export class VoiceService {
	readonly #engines: Record<ProviderId, Engine>;
	readonly #settings: Settings;
	readonly #log: Logger;
	readonly #last: Partial<Record<'hear' | 'speak', {provider: ProviderId; text: string}>> = {};

	constructor(engines: Record<ProviderId, Engine>, settings: Settings, log: Logger) {
		this.#engines = engines;
		this.#settings = settings;
		this.#log = log;
	}

	async #side(what: 'hear' | 'speak', provider: ProviderId): Promise<Side> {
		const last = this.#last[what];
		const problem = await this.#engines[provider].problem();
		return {provider, ready: problem === undefined, ...(problem !== undefined && {problem}), ...(last?.provider === provider && {last: last.text})};
	}

	async status(): Promise<VoiceStatus> {
		const prefs = await this.#settings.load();
		return {hear: await this.#side('hear', prefs.hear), speak: await this.#side('speak', prefs.speak)};
	}

	/** `provider`: the one asked for by name, else the one the user chose. */
	async #ready(what: 'hear' | 'speak', provider?: ProviderId): Promise<{engine: Engine; prefs: VoicePrefs}> {
		const chosen = await this.#settings.load();
		const prefs = provider ? {...chosen, [what]: provider} : chosen;
		const engine = this.#engines[prefs[what]];
		const problem = await engine.problem();
		if (problem !== undefined) throw new VoiceError(problem);
		return {engine, prefs};
	}

	/** Keeps why a request failed for `voice status`: a device shows only a short line, and not for long. */
	#failed(what: 'hear' | 'speak', provider: ProviderId, err: unknown): void {
		if (err instanceof VoiceError) this.#last[what] = {provider, text: err.detail ?? err.message};
	}

	/** Gets the chosen provider ready while the user still speaks. */
	async warm(): Promise<void> {
		const prefs = await this.#settings.load().catch(() => DEFAULTS);
		for (const what of ['hear', 'speak'] as const) {
			const engine = this.#engines[prefs[what]];
			if ((await engine.problem()) === undefined) engine.warm(what);
		}
	}

	async transcribe(pcm: Buffer, opts: {signal?: AbortSignal; provider?: ProviderId} = {}): Promise<string> {
		if (pcm.length % 2 !== 0) throw new VoiceError('The recording is not 16-bit audio');
		if (pcm.length > LIMITS.hearSeconds * VOICE_BYTES_PER_SECOND) throw new VoiceError(`A recording is at most ${LIMITS.hearSeconds} seconds long`);
		const {engine, prefs} = await this.#ready('hear', opts.provider);
		const from = Date.now();
		let text: string;
		try {
			text = await engine.hear(pcm, opts.signal);
		} catch (err) {
			this.#failed('hear', prefs.hear, err);
			throw err;
		}
		delete this.#last.hear;
		this.#log.info('speech recognised', {provider: prefs.hear, seconds: Math.round(pcm.length / VOICE_BYTES_PER_SECOND), ms: Date.now() - from, chars: text.length});
		return text;
	}

	/** Plain text as speech, in parts as they are made. */
	async *speak(text: string, opts: {signal?: AbortSignal; provider?: ProviderId} = {}): AsyncIterable<Buffer> {
		if (text.length > LIMITS.textChars) throw new VoiceError(`At most ${LIMITS.textChars} characters are read at once`);
		if (!/[\p{L}\p{N}]/u.test(text)) return;
		const {engine, prefs} = await this.#ready('speak', opts.provider);
		const from = Date.now();
		let bytes = 0;
		try {
			for await (const pcm of engine.speak(text, voiceOf(prefs), opts.signal)) {
				bytes += pcm.length;
				yield pcm;
			}
		} catch (err) {
			this.#failed('speak', prefs.speak, err);
			throw err;
		}
		delete this.#last.speak;
		this.#log.debug('speech made', {provider: prefs.speak, seconds: Math.round(bytes / VOICE_BYTES_PER_SECOND), ms: Date.now() - from});
	}
}
