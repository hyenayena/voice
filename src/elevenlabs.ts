import {ELEVENLABS, LIMITS, VOICE_BYTES_PER_SECOND} from './config.js';
import {sanitizeText} from './deps/core.js';
import {VoiceError, type Engine} from './engine.js';

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** A voice of the user's ElevenLabs account. */
export type CloudVoice = {
	id: string;
	name: string;
	category: string;
	ukrainian: boolean;
	/** Someone else's, from the Voice Library: the free plan cannot use it through the API. */
	library: boolean;
};

/** The setting's value for "a voice of the account that suits Ukrainian best". */
export const AUTO_VOICE = 'auto';
export const VOICE_ID = /^[A-Za-z0-9]{8,64}$/;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter(isObject) : []);
const text = (v: unknown): string => (typeof v === 'string' ? v : '');

const UK = new Set(['uk', 'ukr', 'ukrainian']);
const isUkrainian = (v: unknown): boolean => UK.has(text(v).toLowerCase().split(/[-_]/)[0] ?? '');

/** Default and own voices are not: a copy from the library has another owner, and its `sharing` says that it is a copy. */
const isLibrary = (v: Record<string, unknown>): boolean =>
	v['category'] !== 'premade' && (v['is_owner'] === false || (isObject(v['sharing']) && text(v['sharing']['status']).startsWith('copied')));

/** Ukrainian is named to the model, so its numbers and stresses are not read as Russian; other text it tells itself. */
export const languageOf = (words: string): string | undefined => (/\p{Script=Cyrillic}/u.test(words) && !/[ыэъё]/i.test(words) ? 'uk' : undefined);

type Cause = 'plan' | 'gone' | 'other';

/** A request ElevenLabs refused. */
class Refusal extends VoiceError {
	/** `plan`: the voice is not for this plan; `gone`: there is no such voice. */
	readonly why: Cause;

	constructor(why: Cause, message: string, detail: string) {
		super(message, detail);
		this.why = why;
	}
}

const PLAN_PAGE = 'elevenlabs.io/app/subscription';
const KEYS_PAGE = 'elevenlabs.io/app/developers/api-keys';

/** What a key must be allowed to do for a request, by the names ElevenLabs shows. */
const permissionFor = (path: string): string => (path.startsWith('/v1/text-to-speech') ? 'Text to Speech' : path.startsWith('/v1/speech-to-text') ? 'Speech to Text' : 'Voices (read)');

/**
 * Why a request was refused. The codes are those of ElevenLabs' error page, and those it does not list but the API sends
 * (quota_exceeded and missing_permissions with 401, paid_plan_required with 402). A 402 alone does not mean "no credits":
 * a Voice Library voice on the free plan is refused with it too. `said` is ElevenLabs' own message, without secrets.
 */
function refusal(status: number, code: string, said: string, path: string): Refusal {
	const make = (why: Cause, short: string, todo = ''): Refusal =>
		new Refusal(why, short, `${short}${todo && `. ${todo}`} (ElevenLabs: ${status}${code && ` ${code}`}${said && `, "${said}"`})`);
	const other = (short: string, todo?: string): Refusal => make('other', short, todo);

	if (code === 'paid_plan_required' || (status === 402 && /library voice/i.test(said))) {
		return make('plan', 'This ElevenLabs voice needs a paid plan', `The free plan cannot use Voice Library voices through the API: choose another one (voice voices), or upgrade at ${PLAN_PAGE}`);
	}
	if (['subscription_required', 'feature_not_available', 'voice_access_denied'].includes(code)) {
		return make(path.startsWith('/v1/text-to-speech') ? 'plan' : 'other', 'The ElevenLabs plan does not allow this', `Choose another voice (voice voices), or see the plan at ${PLAN_PAGE}`);
	}
	if (['insufficient_credits', 'quota_exceeded'].includes(code)) {
		if (/api key/i.test(said)) return other('The credit limit of the ElevenLabs key is reached', `Raise the limit of this key at ${KEYS_PAGE}`);
		return other('Not enough ElevenLabs credits', `See what is left at ${PLAN_PAGE}, and whether the key has a limit of its own at ${KEYS_PAGE}`);
	}
	if (status === 402) return other('ElevenLabs asks for a payment', `It is about the credits or the plan: ${PLAN_PAGE}`);
	if (['insufficient_permissions', 'missing_permissions'].includes(code)) {
		return other(`The ElevenLabs key lacks the permission ${permissionFor(path)}`, `Allow it for this key at ${KEYS_PAGE}; voice needs Text to Speech, Speech to Text and Voices (read)`);
	}
	if (code === 'detected_unusual_activity') return other('ElevenLabs switched off the free plan here', 'It does so when a server or a VPN looks unusual to it; a paid plan is not affected');
	if (code === 'voice_not_found') return make('gone', 'ElevenLabs no longer has this voice', 'Choose another one: voice voices');
	if (['invalid_api_key', 'missing_api_key'].includes(code) || (status === 401 && !code)) return other('ElevenLabs refused the key', 'Put in a new one: account secret <name> key');
	if (status === 429) return other('ElevenLabs is busy; try again', 'Too many requests, or too many at once');
	return other(`ElevenLabs answered ${status}${code && ` ${code}`}`);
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

/** The code of a refusal, and its message: one short line in which nothing looks like a key. */
async function reasonOf(res: Response, key: string): Promise<{code: string; said: string}> {
	const body = await json(res, LIMITS.headBytes);
	const detail = isObject(body) && isObject(body['detail']) ? body['detail'] : {};
	const code = text(detail['code']) || text(detail['status']);
	const said = sanitizeText(text(detail['message']).split(key).join('[key]').replace(/\b(?:sk_\w+|[0-9a-f]{32,})/gi, '[key]'), 160).replace(/\s+/g, ' ').trim();
	return {code: /^\w{1,60}$/.test(code) ? code : '', said};
}

/** Speech through ElevenLabs. */
export class ElevenLabsEngine implements Engine {
	readonly #key: () => Promise<string>;
	readonly #fetch: Fetch;
	/** The account's voices that "auto" may use, the best first; those the plan refused are taken out. */
	#auto: {key: string; at: number; voices: CloudVoice[]} | undefined;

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
		if (!res.ok) {
			const {code, said} = await reasonOf(res, key);
			throw refusal(res.status, code, said, path);
		}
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
				library: isLibrary(v),
				ukrainian: isUkrainian(isObject(v['labels']) ? v['labels']['language'] : undefined) || list(v['verified_languages']).some(l => isUkrainian(l['language'])),
			}));
		const rank = (v: CloudVoice): number => (v.ukrainian ? 0 : 2) + (v.category === 'premade' ? 1 : 0);
		return voices.sort((a, b) => rank(a) - rank(b));
	}

	/** The voices for "auto", asked again after an hour: the plan may have changed. */
	async #candidates(signal: AbortSignal | undefined): Promise<CloudVoice[]> {
		const key = await this.#key();
		if (this.#auto?.key === key && Date.now() - this.#auto.at < LIMITS.voicesMs) return this.#auto.voices;
		const voices = await this.voices(signal);
		if (voices.length === 0) throw new VoiceError('The ElevenLabs account has no voices', 'The ElevenLabs account has no voices: add one in My Voices there');
		this.#auto = {key, at: Date.now(), voices};
		return voices;
	}

	/** The voice "auto" speaks with, when it has been used. */
	get picked(): string | undefined {
		return this.#auto?.voices[0]?.id;
	}

	async #say(id: string, words: string, signal: AbortSignal | undefined): Promise<Response> {
		const language = languageOf(words);
		return this.#ask(
			`/v1/text-to-speech/${encodeURIComponent(id)}/stream?output_format=pcm_16000`,
			{method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({text: words, model_id: ELEVENLABS.speak, ...(language && {language_code: language})})},
			signal,
		);
	}

	/**
	 * "auto" goes on to the next voice when the plan does not allow one. The plan itself cannot be asked: that needs one
	 * more permission of the key. A refused request makes no speech.
	 */
	async #sayAuto(words: string, signal: AbortSignal | undefined): Promise<Response> {
		for (;;) {
			const [voice] = await this.#candidates(signal);
			const from = this.#auto;
			if (!voice || !from) {
				this.#auto = undefined; // one added since then counts at once
				throw new VoiceError(
					'No ElevenLabs voice works on this plan',
					`The ElevenLabs plan allows none of the account's voices through the API. Make your own there (Voice Design), upgrade at ${PLAN_PAGE}, or choose another provider in the settings, tab Voice`,
				);
			}
			try {
				return await this.#say(voice.id, words, signal);
			} catch (err) {
				if (!(err instanceof Refusal) || err.why === 'other') throw err;
				from.voices = from.voices.filter(v => v.id !== voice.id && !(err.why === 'plan' && voice.library && v.library));
			}
		}
	}

	async *speak(words: string, voice: string, signal?: AbortSignal): AsyncIterable<Buffer> {
		const res = await (voice === AUTO_VOICE ? this.#sayAuto(words, signal) : this.#say(voice, words, signal));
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
