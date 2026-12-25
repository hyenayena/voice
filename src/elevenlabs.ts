import {ELEVENLABS, LIMITS, VOICE_BYTES_PER_SECOND} from './config.js';
import {VoiceError, type Engine} from './engine.js';

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** A voice of the user's ElevenLabs account. */
export type CloudVoice = {id: string; name: string; category: string; ukrainian: boolean};

/** The setting's value for "a voice of the account that suits Ukrainian best". */
export const AUTO_VOICE = 'auto';
export const VOICE_ID = /^[A-Za-z0-9]{8,64}$/;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter(isObject) : []);
const text = (v: unknown): string => (typeof v === 'string' ? v : '');

const UK = new Set(['uk', 'ukr', 'ukrainian']);
const isUkrainian = (v: unknown): boolean => UK.has(text(v).toLowerCase().split(/[-_]/)[0] ?? '');

/** Ukrainian is named to the model, so its numbers and stresses are not read as Russian; other text it tells itself. */
export const languageOf = (words: string): string | undefined => (/\p{Script=Cyrillic}/u.test(words) && !/[ыэъё]/i.test(words) ? 'uk' : undefined);

/** Why a request was refused, in words of this module: ElevenLabs' own message is never shown or logged. */
function refusal(status: number, code: string): string {
	if (['insufficient_credits', 'quota_exceeded'].includes(code) || status === 402) return 'The ElevenLabs credits are used up (of the account or of this key)';
	if (['insufficient_permissions', 'missing_permissions'].includes(code)) return 'The ElevenLabs key lacks a permission: it needs Text to Speech, Speech to Text and Voices (read)';
	if (['subscription_required', 'feature_not_available', 'voice_access_denied'].includes(code)) return 'ElevenLabs needs a paid plan for this voice; choose another: voice voices';
	if (code === 'detected_unusual_activity') return 'ElevenLabs switched off the free plan for this server; it needs a paid one';
	if (code === 'voice_not_found') return 'ElevenLabs no longer has the chosen voice; choose another: voice voices';
	if (['invalid_api_key', 'missing_api_key'].includes(code) || status === 401) return 'ElevenLabs refused the key; put in a new one: account secret <name> key';
	if (status === 429) return 'ElevenLabs is busy or gets too many requests; try again';
	return `ElevenLabs answered ${status}`;
}

/** The body as JSON, read up to `max` bytes; undefined when it is something else. */
async function json(res: Response, max: number): Promise<unknown> {
	const parts: Uint8Array[] = [];
	let bytes = 0;
	try {
		for await (const chunk of (res.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
			bytes += chunk.length;
			if (bytes > max) return undefined;
			parts.push(chunk);
		}
		return JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown;
	} catch {
		return undefined;
	}
}

async function codeOf(res: Response): Promise<string> {
	const body = await json(res, LIMITS.headBytes);
	const detail = isObject(body) && isObject(body['detail']) ? body['detail'] : {};
	return text(detail['code']) || text(detail['status']);
}

/** Speech through ElevenLabs. */
export class ElevenLabsEngine implements Engine {
	readonly #key: () => Promise<string>;
	readonly #fetch: Fetch;
	#auto: {key: string; at: number; id: string} | undefined;

	constructor(key: () => Promise<string>, fetcher: Fetch = fetch) {
		this.#key = key;
		this.#fetch = fetcher;
	}

	async problem(): Promise<string | undefined> {
		try {
			await this.#key();
			return undefined;
		} catch (err) {
			return err instanceof VoiceError ? err.message : 'The ElevenLabs key cannot be read';
		}
	}

	async #ask(path: string, init: RequestInit, signal: AbortSignal | undefined): Promise<Response> {
		const key = await this.#key();
		const limit = AbortSignal.timeout(LIMITS.cloudMs);
		let res: Response;
		try {
			res = await this.#fetch(`${ELEVENLABS.url}${path}`, {
				...init,
				headers: {...(init.headers as Record<string, string> | undefined), 'xi-api-key': key},
				signal: signal ? AbortSignal.any([signal, limit]) : limit,
				redirect: 'error',
			});
		} catch (err) {
			if (signal?.aborted) throw err;
			throw new VoiceError(limit.aborted ? 'ElevenLabs did not answer in time' : 'ElevenLabs cannot be reached');
		}
		if (!res.ok) throw new VoiceError(refusal(res.status, await codeOf(res)));
		return res;
	}

	async hear(pcm: Buffer, signal?: AbortSignal): Promise<string> {
		// It refuses recordings under 100 ms; nothing is said in one.
		if (pcm.length < VOICE_BYTES_PER_SECOND / 10) return '';
		const form = new FormData();
		form.set('model_id', ELEVENLABS.hear);
		// No language given: it tells Ukrainian and English apart by itself.
		form.set('file_format', 'pcm_s16le_16');
		form.set('tag_audio_events', 'false');
		form.set('file', new Blob([new Uint8Array(pcm)]), 'speech.pcm');
		const reply = await json(await this.#ask('/v1/speech-to-text', {method: 'POST', body: form}, signal), LIMITS.cloudBytes);
		signal?.throwIfAborted();
		if (!isObject(reply) || typeof reply['text'] !== 'string') throw new VoiceError('ElevenLabs\' answer was not understood');
		return reply['text'].trim();
	}

	/** The voices of the account, those marked as Ukrainian first, the default ones (they leave ElevenLabs at the end of 2026) last. */
	async voices(signal?: AbortSignal): Promise<CloudVoice[]> {
		const reply = await json(await this.#ask('/v2/voices?page_size=100&include_total_count=false', {method: 'GET'}, signal), LIMITS.cloudBytes);
		signal?.throwIfAborted();
		if (!isObject(reply) || !Array.isArray(reply['voices'])) throw new VoiceError('ElevenLabs\' answer was not understood');
		const voices = list(reply['voices'])
			.filter(v => VOICE_ID.test(text(v['voice_id'])))
			.map(v => ({
				id: text(v['voice_id']),
				name: text(v['name']),
				category: text(v['category']),
				ukrainian: isUkrainian(isObject(v['labels']) ? v['labels']['language'] : undefined) || list(v['verified_languages']).some(l => isUkrainian(l['language'])),
			}));
		const rank = (v: CloudVoice): number => (v.ukrainian ? 0 : 2) + (v.category === 'premade' ? 1 : 0);
		return voices.sort((a, b) => rank(a) - rank(b));
	}

	async #voice(chosen: string, signal: AbortSignal | undefined): Promise<string> {
		if (chosen !== AUTO_VOICE) return chosen;
		const key = await this.#key();
		if (this.#auto?.key === key && Date.now() - this.#auto.at < LIMITS.voicesMs) return this.#auto.id;
		const [first] = await this.voices(signal);
		if (!first) throw new VoiceError('The ElevenLabs account has no voices: add one in My Voices there');
		this.#auto = {key, at: Date.now(), id: first.id};
		return first.id;
	}

	async *speak(words: string, voice: string, signal?: AbortSignal): AsyncIterable<Buffer> {
		const id = await this.#voice(voice, signal);
		const language = languageOf(words);
		let res: Response;
		try {
			res = await this.#ask(
				`/v1/text-to-speech/${encodeURIComponent(id)}/stream?output_format=pcm_16000`,
				{method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({text: words, model_id: ELEVENLABS.speak, ...(language && {language_code: language})})},
				signal,
			);
		} catch (err) {
			// The voice picked for the user may be gone: the next request looks again.
			this.#auto = undefined;
			throw err;
		}
		let odd: Buffer = Buffer.alloc(0);
		let bytes = 0;
		try {
			for await (const chunk of (res.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
				bytes += chunk.length;
				if (bytes > LIMITS.cloudBytes) throw new VoiceError('ElevenLabs sent too much');
				const got = Buffer.concat([odd, chunk]);
				const even = got.length & ~1;
				odd = got.subarray(even);
				if (even > 0) yield got.subarray(0, even);
			}
		} catch (err) {
			if (signal?.aborted || err instanceof VoiceError) throw err;
			throw new VoiceError('ElevenLabs stopped halfway');
		}
		if (bytes < 2) throw new VoiceError('ElevenLabs returned no speech');
	}

	warm(): void {}
}
