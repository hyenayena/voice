import type {Credentials, Logger} from '../../../src/api.js';
import {VoiceError} from './engine.js';

const KINDS = {
	gemini: {kind: 'gemini-key', name: 'Gemini'},
	elevenlabs: {kind: 'elevenlabs-key', name: 'ElevenLabs'},
} as const;
const known = new Set<string>();

/** The first usable key of a provider in the account module; asked at each use, so a changed key or grant counts at once. */
export async function providerKey(provider: keyof typeof KINDS, credentials: Credentials | undefined, log: Logger): Promise<string> {
	const {kind, name} = KINDS[provider];
	const none = `${name} needs an API key: account add <name> --kind ${kind}, then account secret <name> key`;
	if (!credentials?.available()) throw new VoiceError(none);
	try {
		for (const a of await credentials.list(kind)) {
			if (a.disabled || a.missing.length > 0) continue;
			const value = await credentials.read(a.name, 'key');
			if (!value) continue;
			if (!known.has(value)) {
				known.add(value);
				log.addRedactor(text => text.split(value).join(`[${kind}]`));
			}
			return value;
		}
	} catch (err) {
		if ((err as {code?: unknown} | null)?.code === 'CREDENTIAL_ACCESS') throw new VoiceError(`voice may not use the ${name} key yet. Allow it (only you can): account grant voice`);
		throw err;
	}
	throw new VoiceError(none);
}
