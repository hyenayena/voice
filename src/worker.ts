import {spawn, type ChildProcessWithoutNullStreams} from 'node:child_process';
import type {Logger} from '../../../src/api.js';
import {LIMITS} from './config.js';

export type Head = {op: 'warm'; what: 'stt' | 'tts'} | {op: 'stt'} | {op: 'tts'; text: string; voice: string};
type Reply = {id: number; bytes?: number; done?: boolean; text?: string; error?: string};
type Job = {id: number; head: Head; payload: Buffer; onAudio?: (pcm: Buffer) => void; done: (text: string) => void; fail: (err: Error) => void};

export type WorkerCommand = {file: string; args: string[]; env: NodeJS.ProcessEnv};

/**
 * The speech process (engine/worker.py): started by the first request, one request at a time, stopped after ten idle
 * minutes to give its memory back. A request that hangs or a broken frame ends the process; the next one starts it anew.
 */
export class Worker {
	readonly #command: WorkerCommand;
	readonly #log: Logger;
	#child: ChildProcessWithoutNullStreams | undefined;
	#buf: Buffer[] = [];
	#have = 0;
	#head: Reply | undefined;
	#jobs: Job[] = [];
	#current: Job | undefined;
	#next = 1;
	#timer: NodeJS.Timeout | undefined;
	#idle: NodeJS.Timeout | undefined;
	#disposed = false;

	constructor(command: WorkerCommand, log: Logger) {
		this.#command = command;
		this.#log = log;
	}

	get running(): boolean {
		return this.#child !== undefined;
	}

	run(head: Head, opts: {payload?: Buffer; onAudio?: (pcm: Buffer) => void; signal?: AbortSignal} = {}): Promise<string> {
		const {signal} = opts;
		if (this.#disposed) return Promise.reject(new Error('The voice module was unloaded'));
		if (signal?.aborted) return Promise.reject(signal.reason);
		if (this.#jobs.length + (this.#current ? 1 : 0) >= LIMITS.queue) return Promise.reject(new Error('Too much speech at once'));
		return new Promise<string>((resolve, reject) => {
			const settle = (fn: () => void): void => {
				signal?.removeEventListener('abort', onAbort);
				fn();
			};
			const job: Job = {
				id: this.#next++,
				head,
				payload: opts.payload ?? Buffer.alloc(0),
				...(opts.onAudio && {onAudio: opts.onAudio}),
				done: text => settle(() => resolve(text)),
				fail: err => settle(() => reject(err)),
			};
			// A waiting request leaves the queue. The running one is let finish unheard: a sentence takes less time
			// than starting the process and loading the models again.
			const onAbort = (): void => {
				this.#jobs = this.#jobs.filter(j => j !== job);
				delete job.onAudio;
				job.fail(signal?.reason instanceof Error ? signal.reason : new Error('Aborted'));
			};
			signal?.addEventListener('abort', onAbort, {once: true});
			this.#jobs.push(job);
			this.#pump();
		});
	}

	#pump(): void {
		if (this.#current) return;
		const job = this.#jobs.shift();
		if (!job) {
			if (!this.#child) return;
			clearTimeout(this.#idle);
			this.#idle = setTimeout(() => this.#stop(), LIMITS.idleMs);
			this.#idle.unref();
			return;
		}
		clearTimeout(this.#idle);
		this.#current = job;
		this.#watch();
		const child = this.#child ?? this.#start();
		child.stdin.write(`${JSON.stringify({id: job.id, ...job.head, ...(job.payload.length > 0 && {bytes: job.payload.length})})}\n`);
		if (job.payload.length > 0) child.stdin.write(job.payload);
	}

	#watch(): void {
		clearTimeout(this.#timer);
		this.#timer = setTimeout(() => this.#broken('no answer in time'), LIMITS.requestMs);
		this.#timer.unref();
	}

	#start(): ChildProcessWithoutNullStreams {
		const {file, args, env} = this.#command;
		const child = spawn(file, args, {env, stdio: ['pipe', 'pipe', 'pipe']});
		this.#child = child;
		this.#log.info('speech worker started');
		child.stdout.on('data', (d: Buffer) => child === this.#child && this.#data(d));
		child.stderr.setEncoding('utf8');
		child.stderr.on('data', (s: string) => this.#log.debug('speech worker', {line: s.trim().slice(0, 300)}));
		// quiet: "close" follows and tells
		child.stdin.on('error', () => undefined);
		child.on('error', () => child === this.#child && this.#broken('it does not start'));
		child.on('close', code => child === this.#child && this.#broken(`it ended (${code ?? 'signal'})`));
		return child;
	}

	#take(n: number): Buffer {
		const all = this.#buf.length === 1 ? (this.#buf[0] as Buffer) : Buffer.concat(this.#buf);
		this.#buf = all.length > n ? [all.subarray(n)] : [];
		this.#have = all.length - n;
		return all.subarray(0, n);
	}

	#data(d: Buffer): void {
		this.#buf.push(d);
		this.#have += d.length;
		for (;;) {
			if (!this.#head) {
				const all = Buffer.concat(this.#buf);
				this.#buf = [all];
				const end = all.indexOf(10);
				if (end < 0) {
					if (all.length > LIMITS.headBytes) this.#broken('a bad frame');
					return;
				}
				try {
					this.#head = JSON.parse(this.#take(end + 1).toString('utf8')) as Reply;
				} catch {
					return this.#broken('a bad frame');
				}
			}
			const bytes = this.#head.bytes ?? 0;
			if (this.#have < bytes) return;
			const reply = this.#head;
			this.#head = undefined;
			this.#reply(reply, bytes > 0 ? this.#take(bytes) : undefined);
			if (this.#have === 0) return;
		}
	}

	#reply(r: Reply, pcm: Buffer | undefined): void {
		const job = this.#current;
		if (!job || r.id !== job.id) return;
		if (pcm) {
			this.#watch();
			job.onAudio?.(pcm);
			return;
		}
		if (!r.done && r.error === undefined) return;
		clearTimeout(this.#timer);
		this.#current = undefined;
		if (r.error !== undefined) {
			this.#log.warn('speech request failed', {op: job.head.op, error: r.error});
			job.fail(new Error('The speech engine failed'));
		} else job.done(r.text ?? '');
		this.#pump();
	}

	#stop(): void {
		const child = this.#child;
		this.#child = undefined;
		this.#buf = [];
		this.#have = 0;
		this.#head = undefined;
		clearTimeout(this.#timer);
		clearTimeout(this.#idle);
		child?.kill('SIGKILL');
	}

	#broken(why: string): void {
		this.#log.warn('speech worker stopped', {why});
		this.#stop();
		const job = this.#current;
		this.#current = undefined;
		job?.fail(new Error('The speech engine stopped'));
		this.#pump();
	}

	dispose(): void {
		this.#disposed = true;
		this.#stop();
		const waiting = [...(this.#current ? [this.#current] : []), ...this.#jobs];
		this.#current = undefined;
		this.#jobs = [];
		for (const j of waiting) j.fail(new Error('The voice module was unloaded'));
	}
}
