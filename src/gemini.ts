import {GEMINI, LIMITS, VOICE_RATE} from './config.js';
import {VoiceError, type Engine} from './engine.js';

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter(isObject) : []);

/** PCM with a WAV header, the form Gemini takes recordings in. */
export function wav(pcm: Buffer): Buffer {
	const head = Buffer.alloc(44);
	head.write('RIFF', 0, 'ascii');
	head.writeUInt32LE(36 + pcm.length, 4);
	head.write('WAVEfmt ', 8, 'ascii');
	head.writeUInt32LE(16, 16);
	head.writeUInt16LE(1, 20);
	head.writeUInt16LE(1, 22);
	head.writeUInt32LE(VOICE_RATE, 24);
	head.writeUInt32LE(VOICE_RATE * 2, 28);
	head.writeUInt16LE(2, 32);
	head.writeUInt16LE(16, 34);
	head.write('data', 36, 'ascii');
	head.writeUInt32LE(pcm.length, 40);
	return Buffer.concat([head, pcm]);
}

const refusal = (status: number): string => {
	if (status === 400 || status === 401 || status === 403) return `Gemini refused the key or the request (${status})`;
	if (status === 429) return 'Gemini\'s limit is used up; try later';
	return `Gemini answered ${status}`;
};

/** Speech through Google's Gemini API. Nothing is kept there as an interaction (`store: false`). */
export class GeminiEngine implements Engine {
	readonly #key: () => Promise<string>;
	readonly #fetch: Fetch;

	constructor(key: () => Promise<string>, fetcher: Fetch = fetch) {
		this.#key = key;
		this.#fetch = fetcher;
	}

	async problem(): Promise<string | undefined> {
		try {
			await this.#key();
			return undefined;
		} catch (err) {
			return err instanceof VoiceError ? err.message : 'The Gemini key cannot be read';
		}
	}

	async #post(body: Record<string, unknown>, signal: AbortSignal | undefined): Promise<Response> {
		const key = await this.#key();
		const limit = AbortSignal.timeout(LIMITS.cloudMs);
		let res: Response;
		try {
			res = await this.#fetch(GEMINI.url, {
				method: 'POST',
				headers: {'content-type': 'application/json', 'x-goog-api-key': key},
				body: JSON.stringify({...body, store: false}),
				signal: signal ? AbortSignal.any([signal, limit]) : limit,
				redirect: 'error',
			});
		} catch (err) {
			if (signal?.aborted) throw err;
			throw new VoiceError(limit.aborted ? 'Gemini did not answer in time' : 'Gemini cannot be reached');
		}
		if (!res.ok) {
			// quiet: the refusal below tells
			await res.body?.cancel().catch(() => undefined);
			throw new VoiceError(refusal(res.status));
		}
		return res;
	}

	async hear(pcm: Buffer, signal?: AbortSignal): Promise<string> {
		// No language given: it tells Ukrainian and English apart by itself.
		const res = await this.#post(
			{
				model: GEMINI.hear,
				input: [{type: 'audio', data: wav(pcm).toString('base64'), mime_type: 'audio/wav'}],
				generation_config: {transcription_config: {language_codes: []}},
			},
			signal,
		);
		// quiet: not JSON: refused on the next line
		const reply = (await res.json().catch(() => undefined)) as unknown;
		if (!isObject(reply) || !Array.isArray(reply['steps'])) throw new VoiceError('Gemini\'s answer was not understood');
		return list(reply['steps'])
			.filter(s => s['type'] === 'model_output')
			.flatMap(s => list(s['content']))
			.map(c => (c['type'] === 'text' && typeof c['text'] === 'string' ? c['text'] : ''))
			.join('')
			.trim();
	}

	async *speak(text: string, voice: string, signal?: AbortSignal): AsyncIterable<Buffer> {
		const res = await this.#post(
			{
				model: GEMINI.speak,
				input: [{type: 'user_input', content: [{type: 'text', text}]}],
				response_format: {type: 'audio', mime_type: 'audio/l16', sample_rate: VOICE_RATE},
				generation_config: {speech_config: [{voice}]},
				stream: true,
			},
			signal,
		);
		let odd: Buffer = Buffer.alloc(0);
		let heard = false;
		for await (const event of events(res)) {
			if (event['event_type'] === 'error') throw new VoiceError('Gemini stopped halfway');
			const delta = event['event_type'] === 'step.delta' && isObject(event['delta']) ? event['delta'] : undefined;
			if (delta?.['type'] !== 'audio' || typeof delta['data'] !== 'string') continue;
			const got = Buffer.concat([odd, Buffer.from(delta['data'], 'base64')]);
			const even = got.length & ~1;
			odd = got.subarray(even);
			if (even === 0) continue;
			heard = true;
			yield got.subarray(0, even);
		}
		if (!heard) throw new VoiceError('Gemini returned no speech');
	}

	warm(): void {}
}

/** The JSON of each `data:` line of a server-sent event stream. */
async function* events(res: Response): AsyncGenerator<Record<string, unknown>> {
	const decoder = new TextDecoder();
	let rest = '';
	let bytes = 0;
	for await (const chunk of (res.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
		bytes += chunk.length;
		if (bytes > LIMITS.cloudBytes) throw new VoiceError('Gemini sent too much');
		rest += decoder.decode(chunk, {stream: true});
		const lines = rest.split(/\r?\n/);
		rest = lines.pop() ?? '';
		for (const line of lines) {
			if (!line.startsWith('data:')) continue;
			try {
				const event = JSON.parse(line.slice(5)) as unknown;
				if (isObject(event)) yield event;
			} catch {
				// quiet: "[DONE]" and the like
			}
		}
	}
}
