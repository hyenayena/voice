import path from 'node:path';
import type {ModulePlugin} from '../../../src/api.js';
import {createVoiceCommand} from './commands.js';
import {providerKey} from './credentials.js';
import {ElevenLabsEngine} from './elevenlabs.js';
import {GeminiEngine} from './gemini.js';
import {LocalEngine} from './local.js';
import {noopLog} from './log.js';
import {Models} from './models.js';
import {configureVoice} from './public.js';
import {VoiceService} from './service.js';
import {Settings} from './settings.js';

const plugin: ModulePlugin = host => {
	const log = (host.log ?? noopLog).child('voice');
	const models = new Models(path.join(host.dataDir, 'models'));
	const settings = new Settings(host.dataDir, log);
	const local = new LocalEngine(models, log);
	const elevenlabs = new ElevenLabsEngine(() => providerKey('elevenlabs', host.credentials, log));
	const service = new VoiceService({local, gemini: new GeminiEngine(() => providerKey('gemini', host.credentials, log)), elevenlabs}, settings, log);
	const off = configureVoice(service);
	// A reload (mod reload): the speech process of this copy ends, and other modules find the new one.
	host.onDispose?.(() => {
		off();
		local.dispose();
	});
	log.debug('plugin loaded');
	return [createVoiceCommand({service, models, settings, elevenlabs})];
};

export default plugin;
