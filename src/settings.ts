import {randomUUID} from 'node:crypto';
import {mkdir, readFile, rename, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import type {Logger, SettingOption, SettingsTab} from '../../../src/api.js';
import {AUTO_VOICE, VOICE_ID} from './elevenlabs.js';
import {GEMINI_VOICES, LOCAL_VOICES, PROVIDERS} from './config.js';

const CHOICES = {hear: PROVIDERS, speak: PROVIDERS, localVoice: LOCAL_VOICES, geminiVoice: GEMINI_VOICES} as const;
type Key = keyof typeof CHOICES;
export type VoicePrefs = {[K in Key]: (typeof CHOICES)[K][number]} & {/** An ElevenLabs voice id, or AUTO_VOICE. */ elevenlabsVoice: string};

/** The voice of the provider that speaks. */
export const voiceOf = (p: VoicePrefs): string => ({local: p.localVoice, gemini: p.geminiVoice, elevenlabs: p.elevenlabsVoice})[p.speak];

/** Local by default: nothing leaves this server until the user picks a cloud provider. */
export const DEFAULTS: VoicePrefs = {hear: 'local', speak: 'local', localVoice: 'Siren', geminiVoice: 'Kore', elevenlabsVoice: AUTO_VOICE};

/** voice.json in the module's data. Read anew each time: a window may set it while the service uses it. */
export class Settings {
	readonly #dir: string;
	readonly #log: Logger;

	constructor(dir: string, log: Logger) {
		this.#dir = dir;
		this.#log = log;
	}

	async load(): Promise<VoicePrefs> {
		let raw: Record<string, unknown>;
		try {
			raw = Object(JSON.parse(await readFile(path.join(this.#dir, 'voice.json'), 'utf8'))) as Record<string, unknown>;
		} catch (err) {
			if ((err as {code?: unknown}).code !== 'ENOENT') this.#log.warn('voice settings unreadable; using the defaults');
			return {...DEFAULTS};
		}
		const pick = <K extends Key>(key: K): VoicePrefs[K] => ((CHOICES[key] as readonly unknown[]).includes(raw[key]) ? raw[key] : DEFAULTS[key]) as VoicePrefs[K];
		const own = raw['elevenlabsVoice'];
		const elevenlabsVoice = typeof own === 'string' && VOICE_ID.test(own) ? own : DEFAULTS.elevenlabsVoice;
		return {hear: pick('hear'), speak: pick('speak'), localVoice: pick('localVoice'), geminiVoice: pick('geminiVoice'), elevenlabsVoice};
	}

	async set(key: Key | 'elevenlabsVoice', value: string): Promise<void> {
		const known = key === 'elevenlabsVoice' ? value === AUTO_VOICE || VOICE_ID.test(value) : (CHOICES[key] as readonly string[]).includes(value);
		if (!known) throw new Error('Unknown option');
		const next = {v: 1, ...(await this.load()), [key]: value};
		await mkdir(this.#dir, {recursive: true, mode: 0o700});
		const tmp = path.join(this.#dir, `voice.json.${randomUUID()}.tmp`);
		try {
			await writeFile(tmp, `${JSON.stringify(next)}\n`, {mode: 0o600});
			await rename(tmp, path.join(this.#dir, 'voice.json'));
		} finally {
			await rm(tmp, {force: true});
		}
		this.#log.info('voice setting set', {key, value});
	}
}

const named = (names: readonly string[], about: Record<string, string> = {}): SettingOption[] => names.map(n => ({value: n, label: n, ...(about[n] && {description: about[n]})}));

export function voiceTab(settings: Settings): SettingsTab {
	const setting = (key: Key, label: string, description: string, options: SettingOption[]) => ({
		key,
		label,
		description,
		options,
		get: async () => (await settings.load())[key],
		set: (value: string) => settings.set(key, value),
	});
	return {
		title: 'Voice',
		settings: [
			setting('hear', 'Speech recognition', 'What turns your recordings into text; applies now', [
				{value: 'local', label: 'Local', description: 'on this server; no recording leaves it (needs voice setup once)'},
				{value: 'gemini', label: 'Gemini', description: 'recordings go to Google; needs a Gemini key'},
				{value: 'elevenlabs', label: 'ElevenLabs', description: 'recordings go to ElevenLabs; needs an ElevenLabs key'},
			]),
			setting('speak', 'Speaking', 'What reads the answers aloud; applies now', [
				{value: 'local', label: 'Local', description: 'on this server, made for Ukrainian; English words sound Ukrainian'},
				{value: 'gemini', label: 'Gemini', description: 'the text goes to Google; needs a Gemini key; Ukrainian is not on Google\'s list of languages'},
				{value: 'elevenlabs', label: 'ElevenLabs', description: 'the text goes to ElevenLabs; needs an ElevenLabs key; speaks Ukrainian; its voice: voice voices'},
			]),
			setting('localVoice', 'Local voice', 'The voice of local speaking', named(LOCAL_VOICES, {Siren: 'female', Boyd: 'male'})),
			setting('geminiVoice', 'Gemini voice', 'The voice of speaking through Gemini', named(GEMINI_VOICES)),
		],
	};
}
