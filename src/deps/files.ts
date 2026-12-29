import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const ENTRY = new URL('../../../files/src/public.ts', import.meta.url);
const MANIFEST = new URL('../../../files/yena.json', import.meta.url);

type SharedFile = {id: string; name: string; path: string; size: number};
export type Files = {
	sharedFiles(): {put(bytes: Buffer, name: string, from: string): Promise<SharedFile>};
	readShared(id: string, read: (file: string) => Promise<Buffer>): Promise<{file: SharedFile; bytes: Buffer}>;
	readPlain(file: string): Promise<Buffer>;
};

/** The files chats pass to one another; undefined when that module is not installed. */
export async function loadFiles(): Promise<Files | undefined> {
	return existsSync(fileURLToPath(MANIFEST)) ? ((await import(ENTRY.href)) as Files) : undefined;
}
