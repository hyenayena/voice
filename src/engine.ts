/** One provider of speech. Audio is PCM at VOICE_RATE. */
export type Engine = {
	/** Why it cannot work now, in words for the user; undefined when it can. */
	problem(): Promise<string | undefined>;
	hear(pcm: Buffer, signal?: AbortSignal): Promise<string>;
	speak(text: string, voice: string, signal?: AbortSignal): AsyncIterable<Buffer>;
	/** Gets ready ahead of a request (loads a model); its failure shows at the request itself. */
	warm(what: 'hear' | 'speak'): void;
};

/** An error whose message is meant for the user, short enough for a small screen. */
export class VoiceError extends Error {
	/** The whole reason for the console: what to do, and what the provider itself said. */
	readonly detail: string | undefined;

	constructor(message: string, detail?: string) {
		super(message);
		this.detail = detail;
	}
}
