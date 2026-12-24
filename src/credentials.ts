import type {Credentials, Logger} from '../../../src/api.js';
import {VoiceError} from './engine.js';

const KEY_KIND = 'gemini-key';
const known = new Set<string>();

/** The first usable Gemini key of the account module; asked at each use, so a changed key or grant counts at once. */
export async function geminiKey(credentials: Credentials | undefined, log: Logger): Promise<string> {
	const none = 'Gemini needs an API key: account add <name> gemini-key, then account secret <name> key';
	if (!credentials?.available()) throw new VoiceError(none);
	try {
		for (const a of await credentials.list(KEY_KIND)) {
			if (a.disabled || a.missing.length > 0) continue;
			const value = await credentials.read(a.name, 'key');
			if (!value) continue;
			if (!known.has(value)) {
				known.add(value);
				log.addRedactor(text => text.split(value).join('[gemini key]'));
			}
			return value;
		}
	} catch (err) {
		if ((err as {code?: unknown} | null)?.code === 'CREDENTIAL_ACCESS') throw new VoiceError('voice may not use the Gemini key yet. Allow it (only you can): account grant voice');
		throw err;
	}
	throw new VoiceError(none);
}
