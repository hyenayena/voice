/**
 * Speech for other modules. It works in yena's service, where the module is loaded; elsewhere `voiceService()` is
 * undefined. Audio is 16 kHz mono 16-bit little-endian PCM (VOICE_RATE).
 */
import type {VoiceService} from './service.js';

export {VOICE_RATE} from './config.js';
export {VoiceError} from './engine.js';
export {SpokenText} from './spoken.js';
export type {Side, VoiceService, VoiceStatus} from './service.js';

let service: VoiceService | undefined;

export const voiceService = (): VoiceService | undefined => service;

export function configureVoice(s: VoiceService): () => void {
	service = s;
	return () => {
		if (service === s) service = undefined;
	};
}
