/** One provider of speech. Audio is PCM at VOICE_RATE. */
export type Engine = {
	/** Why it cannot work now, in words for the user; undefined when it can. */
	problem(): Promise<string | undefined>;
	hear(pcm: Buffer, signal?: AbortSignal): Promise<string>;
	speak(text: string, voice: string, signal?: AbortSignal): AsyncIterable<Buffer>;
	/** Gets ready ahead of a request (loads a model); its failure shows at the request itself. */
	warm(what: 'hear' | 'speak'): void;
};

/** An error whose message is meant for the user. */
export class VoiceError extends Error {}
