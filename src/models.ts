import {createHash, randomUUID} from 'node:crypto';
import {mkdir, open, readdir, rename, rm, stat} from 'node:fs/promises';
import path from 'node:path';
import {LIMITS} from './config.js';

export type ModelFile = {path: string; url: string; size: number; sha256: string};

const hub = (repo: string, commit: string, file: string): string => `https://huggingface.co/${repo}/resolve/${commit}/${file}`;
const parakeet = (file: string, size: number, sha256: string): ModelFile => ({
	path: `parakeet-v3/${file}`,
	url: hub('istupakov/parakeet-tdt-0.6b-v3-onnx', '14bad591109f9512ad41f964d38c55b3c5d4a67e', file),
	size,
	sha256,
});
const liltts = (file: string, size: number, sha256: string): ModelFile => ({
	path: `liltts/${file}`,
	url: hub('skypro1111/liltts', 'b90c3b40bf8aa8c42d68a0ba4537e8d06c985d84', `web/${file}`),
	size,
	sha256,
});

/** Pinned to one revision and checked by SHA-256: a file changed at its source is refused. */
export const MODEL_FILES: readonly ModelFile[] = [
	parakeet('encoder-model.int8.onnx', 636_386_400, '9aae7296cc0207f48dab8f983a8a359ec21cf7bdc224d0e70af1a817681cc441'),
	parakeet('decoder_joint-model.int8.onnx', 23_543_873, '4a4a463225c6fb65618ce2d26b4a38e825a372a170b7dcbc1cd23a3e6d6dc5b0'),
	parakeet('nemo128.onnx', 138_778, '52a876971ab68a567d3654ae5790234601146ca2808381204e00fdc5b99a3c07'),
	parakeet('vocab.txt', 93_939, 'd58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d'),
	liltts('model.onnx', 73_892_291, '8f78004735d0f3f1d068b3f2dfcdc881b2191f4e38458f06c66c176fee5ea05d'),
	liltts('stress.bin.gz', 5_360_957, '49c4f452e063183c12859caf546d447ddd9268a83146a974c0f2205858cd3e39'),
];

type Fetch = (url: string, init: {signal: AbortSignal}) => Promise<Response>;

/** The model files under `dir`; a file is there only once it was whole and its checksum matched. */
export class Models {
	readonly dir: string;
	readonly files: readonly ModelFile[];
	readonly #fetch: Fetch;

	constructor(dir: string, files: readonly ModelFile[] = MODEL_FILES, fetcher: Fetch = fetch) {
		this.dir = dir;
		this.files = files;
		this.#fetch = fetcher;
	}

	async missing(): Promise<ModelFile[]> {
		const there = await Promise.all(this.files.map(f => stat(path.join(this.dir, f.path)).then(s => s.isFile() && s.size === f.size, () => false)));
		return this.files.filter((_, i) => !there[i]);
	}

	async download(file: ModelFile, signal?: AbortSignal): Promise<void> {
		const target = path.join(this.dir, file.path);
		const folder = path.dirname(target);
		await mkdir(folder, {recursive: true, mode: 0o700});
		// Parts left by a download that was cut (one download runs at a time).
		for (const name of await readdir(folder)) if (name.endsWith('.part')) await rm(path.join(folder, name), {force: true});
		const part = `${target}.${randomUUID()}.part`;
		const stalled = new AbortController();
		const all = signal ? AbortSignal.any([signal, stalled.signal]) : stalled.signal;
		let timer = setTimeout(() => stalled.abort(), LIMITS.stallMs);
		const out = await open(part, 'wx', 0o600);
		try {
			const res = await this.#fetch(file.url, {signal: all});
			if (!res.ok || !res.body) throw new Error(`${file.path}: the server answered ${res.status}`);
			const hash = createHash('sha256');
			let size = 0;
			for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
				clearTimeout(timer);
				timer = setTimeout(() => stalled.abort(), LIMITS.stallMs);
				size += chunk.length;
				if (size > file.size) break;
				hash.update(chunk);
				await out.writeFile(chunk);
			}
			if (size !== file.size || hash.digest('hex') !== file.sha256) throw new Error(`${file.path}: the download does not match its checksum`);
			await out.close();
			await rename(part, target);
		} catch (err) {
			if (stalled.signal.aborted) throw new Error(`${file.path}: the download stopped halfway`);
			throw err;
		} finally {
			clearTimeout(timer);
			// quiet: closed already, or the error above tells
			await out.close().catch(() => undefined);
			await rm(part, {force: true});
		}
	}
}
