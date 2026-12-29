import {spawn} from 'node:child_process';
import {LIMITS, VOICE_BYTES_PER_SECOND, VOICE_RATE} from './config.js';
import {VoiceError} from './engine.js';

/** 16-bit PCM of a WAV file as this module's audio (16 kHz, one channel); undefined when it is something else. */
export function readWav(b: Buffer): Buffer | undefined {
	if (b.length < 44 || b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WAVE') return undefined;
	let format: {channels: number; rate: number} | undefined;
	for (let at = 12; at + 8 <= b.length; ) {
		const id = b.toString('latin1', at, at + 4);
		// A size of a streamed file may say more than there is.
		const size = Math.min(b.readUInt32LE(at + 4), b.length - at - 8);
		const from = at + 8;
		if (id === 'fmt ' && size >= 16) {
			const [kind, channels, rate, bits] = [b.readUInt16LE(from), b.readUInt16LE(from + 2), b.readUInt32LE(from + 4), b.readUInt16LE(from + 14)];
			if ((kind !== 1 && kind !== 0xfffe) || bits !== 16 || channels < 1 || channels > 8 || rate < 8000 || rate > 192_000) return undefined;
			format = {channels, rate};
		}
		if (id === 'data') return format && resample(b.subarray(from, from + size), format.channels, format.rate);
		at = from + size + (size % 2);
	}
	return undefined;
}

// Each new sample is the mean of the old ones it covers: enough for speech, and no high tone folds back as noise.
function resample(pcm: Buffer, channels: number, rate: number): Buffer {
	const frames = Math.floor(pcm.length / 2 / channels);
	const one = new Float32Array(frames);
	for (let i = 0; i < frames; i++) {
		let sum = 0;
		for (let c = 0; c < channels; c++) sum += pcm.readInt16LE((i * channels + c) * 2);
		one[i] = sum / channels;
	}
	const step = rate / VOICE_RATE;
	const out = Buffer.alloc(Math.floor(frames / step) * 2);
	for (let i = 0; i < out.length / 2; i++) {
		const from = Math.floor(i * step);
		const to = Math.min(frames, Math.max(from + 1, Math.floor((i + 1) * step)));
		let sum = 0;
		for (let j = from; j < to; j++) sum += one[j]!;
		out.writeInt16LE(Math.round(sum / (to - from)), i * 2);
	}
	return out;
}

/** Any recording as this module's audio: WAV by itself, the rest through ffmpeg when it is there. */
export async function toPcm(file: Buffer, signal?: AbortSignal, command = 'ffmpeg'): Promise<Buffer> {
	const own = readWav(file);
	if (own) return own;
	const max = LIMITS.fileSeconds * VOICE_BYTES_PER_SECOND;
	return new Promise((resolve, reject) => {
		// It reads the bytes only: a playlist in them must not make it open files or addresses.
		const p = spawn(command, ['-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'pipe', '-i', 'pipe:0', '-vn', '-t', `${LIMITS.fileSeconds + 1}`, '-ac', '1', '-ar', `${VOICE_RATE}`, '-f', 's16le', 'pipe:1'], {
			stdio: ['pipe', 'pipe', 'ignore'],
			env: {PATH: process.env['PATH'] ?? ''},
			signal: AbortSignal.any([AbortSignal.timeout(LIMITS.cloudMs), ...(signal ? [signal] : [])]),
		});
		const parts: Buffer[] = [];
		let size = 0;
		p.stdout.on('data', (d: Buffer) => {
			size += d.length;
			if (size <= max + VOICE_BYTES_PER_SECOND * 2) parts.push(d);
		});
		p.on('error', err => reject(new VoiceError((err as NodeJS.ErrnoException).code === 'ENOENT' ? 'Only 16-bit WAV is read here; other formats need ffmpeg on this server' : 'The recording could not be read')));
		p.on('close', code => (code === 0 && size > 0 ? resolve(Buffer.concat(parts)) : reject(new VoiceError('The file is no recording that can be read'))));
		// quiet: ffmpeg stops reading what it does not need; how it ends tells the rest
		p.stdin.on('error', () => undefined);
		p.stdin.end(file);
	});
}

const QUIET_MS = 200;
const LOOK_BACK_SECONDS = 15;

/** Parts of at most `seconds`, cut at the quietest place near the end of each, so that no word is cut in two. */
export function splitSpeech(pcm: Buffer, seconds: number = LIMITS.hearSeconds): Buffer[] {
	const max = seconds * VOICE_BYTES_PER_SECOND;
	const piece = (QUIET_MS / 1000) * VOICE_BYTES_PER_SECOND;
	const out: Buffer[] = [];
	let from = 0;
	while (pcm.length - from > max) {
		let best = {at: from + max, sum: Infinity};
		for (let at = from + max - piece; at > from + Math.max(piece, max - LOOK_BACK_SECONDS * VOICE_BYTES_PER_SECOND); at -= piece) {
			let sum = 0;
			for (let i = at; i < at + piece; i += 2) sum += Math.abs(pcm.readInt16LE(i));
			if (sum < best.sum) best = {at: at + piece / 2, sum};
		}
		out.push(pcm.subarray(from, best.at));
		from = best.at;
	}
	if (from < pcm.length) out.push(pcm.subarray(from));
	return out;
}

/** Parts of a text that are read in one go, cut after a line or a sentence where there is one. */
export function splitText(text: string, max: number = LIMITS.textChars): string[] {
	const out: string[] = [];
	let rest = text.trim();
	while (rest.length > max) {
		const head = rest.slice(0, max);
		const line = head.lastIndexOf('\n');
		const sentence = Math.max(...['. ', '! ', '? ', '… '].map(e => head.lastIndexOf(e) + 1));
		const cut = line > max / 2 ? line : sentence > max / 2 ? sentence : head.lastIndexOf(' ') > 0 ? head.lastIndexOf(' ') : max;
		out.push(rest.slice(0, cut).trim());
		rest = rest.slice(cut).trim();
	}
	if (rest) out.push(rest);
	return out;
}
