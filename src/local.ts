import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import type {Logger} from '../../../src/api.js';
import {VoiceError, type Engine} from './engine.js';
import type {Models} from './models.js';
import {Stream} from './stream.js';
import {Worker, type WorkerCommand} from './worker.js';

const PYTHON = 'python3';
const WORKER = fileURLToPath(new URL('../engine/worker.py', import.meta.url));

/** The worker gets a bare environment: it needs no secret of yena's. */
const env = (): NodeJS.ProcessEnv => ({PATH: process.env['PATH'], LANG: 'C.UTF-8', PYTHONDONTWRITEBYTECODE: '1'});

export const workerCommand = (modelsDir: string): WorkerCommand => ({file: PYTHON, args: ['-I', WORKER, modelsDir], env: env()});

/** Whether the packages of bin/install are here. */
export const hasPackages = (): Promise<boolean> =>
	new Promise(resolve => {
		const probe = 'import importlib.util as u, sys; sys.exit(any(u.find_spec(m) is None for m in ("numpy", "num2words", "onnxruntime")))';
		const child = spawn(PYTHON, ['-I', '-c', probe], {env: env(), stdio: 'ignore', timeout: 10_000});
		child.on('error', () => resolve(false));
		child.on('close', code => resolve(code === 0));
	});

/** Speech on this server: Parakeet hears, liltts speaks, both in the worker process. */
export class LocalEngine implements Engine {
	readonly #models: Models;
	readonly #worker: Worker;
	readonly #probe: () => Promise<boolean>;
	#packages = false;

	constructor(models: Models, log: Logger, opts: {command?: WorkerCommand; probe?: () => Promise<boolean>} = {}) {
		this.#models = models;
		this.#worker = new Worker(opts.command ?? workerCommand(models.dir), log);
		this.#probe = opts.probe ?? hasPackages;
	}

	get running(): boolean {
		return this.#worker.running;
	}

	async problem(): Promise<string | undefined> {
		this.#packages ||= await this.#probe();
		if (!this.#packages) return 'Local speech needs a new image: ./yenapi build, then ./yenapi rebuild';
		if ((await this.#models.missing()).length > 0) return 'The speech models are not downloaded: voice setup';
		return undefined;
	}

	hear(pcm: Buffer, signal?: AbortSignal): Promise<string> {
		return this.#worker.run({op: 'stt'}, {payload: pcm, ...(signal && {signal})});
	}

	async *speak(text: string, voice: string, signal?: AbortSignal): AsyncIterable<Buffer> {
		const out = new Stream<Buffer>();
		const gone = new AbortController();
		const all = signal ? AbortSignal.any([signal, gone.signal]) : gone.signal;
		this.#worker.run({op: 'tts', text, voice}, {onAudio: pcm => out.push(pcm), signal: all}).then(
			() => out.end(),
			err => out.end(err instanceof Error ? err : new VoiceError('The speech engine failed')),
		);
		try {
			yield* out;
		} finally {
			gone.abort();
		}
	}

	warm(what: 'hear' | 'speak'): void {
		this.#worker.run({op: 'warm', what: what === 'hear' ? 'stt' : 'tts'}).catch(() => undefined);
	}

	dispose(): void {
		this.#worker.dispose();
	}
}
