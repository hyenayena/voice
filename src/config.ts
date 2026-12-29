/** All audio of this module, in and out: 16 kHz mono 16-bit little-endian PCM. */
export const VOICE_RATE = 16_000;
export const VOICE_BYTES_PER_SECOND = VOICE_RATE * 2;

export const PROVIDERS = ['local', 'gemini', 'elevenlabs'] as const;
export type ProviderId = (typeof PROVIDERS)[number];

export const LOCAL_VOICES = ['Siren', 'Boyd'] as const;
export const GEMINI_VOICES = ['Kore', 'Aoede', 'Leda', 'Zephyr', 'Puck', 'Charon', 'Orus', 'Fenrir'] as const;

export const GEMINI = {
	url: 'https://generativelanguage.googleapis.com/v1beta/interactions',
	hear: 'gemini-transcribe-1',
	speak: 'gemini-3.8-flash-tts',
} as const;

export const ELEVENLABS = {
	url: 'https://api.elevenlabs.io',
	hear: 'scribe_v3',
	speak: 'eleven_flash_v2_5',
} as const;

export const LIMITS = {
	hearSeconds: 120,
	textChars: 4000,
	/** Of a recording and a text a command is given; they go to the provider in parts. */
	fileSeconds: 30 * 60,
	fileChars: 30_000,
	/** Requests waiting for the worker, the running one included. */
	queue: 8,
	/** The first request also loads the models. */
	requestMs: 120_000,
	idleMs: 10 * 60_000,
	headBytes: 64 * 1024,
	stallMs: 60_000,
	cloudMs: 60_000,
	cloudBytes: 32 * 1024 * 1024,
	/** How long the voice found for "auto" is used before the account's voices are asked again. */
	voicesMs: 60 * 60_000,
} as const;
