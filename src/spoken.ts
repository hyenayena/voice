import {speakable} from './speakable.js';

const SENTENCE = /[.!?…]["'»”)\]]*\s+/g;

/**
 * Markdown that is still being written, given out as pieces to read aloud: a sentence or a line as soon as it is
 * whole. Code blocks stay out.
 */
export class SpokenText {
	#rest = '';
	#fence: string | undefined;

	push(text: string): string[] {
		this.#rest += text;
		const out: string[] = [];
		for (let end = this.#rest.indexOf('\n'); end >= 0; end = this.#rest.indexOf('\n')) {
			this.#line(this.#rest.slice(0, end), out);
			this.#rest = this.#rest.slice(end + 1);
		}
		// A sentence of an unfinished line: not in code, a table, or a line that may yet turn out to be a fence.
		if (this.#fence === undefined && !/^\s*(?:[`~|]|$)/.test(this.#rest)) {
			let cut = 0;
			for (const m of this.#rest.matchAll(SENTENCE)) {
				const upTo = m.index + m[0].length;
				const head = this.#rest.slice(0, upTo);
				const open = (head.match(/`/g)?.length ?? 0) % 2 === 1 || /^\s*\d+[.)]\s+$/.test(head) || /\[[^\]]*$/.test(head);
				if (!open) cut = upTo;
			}
			if (cut > 0) {
				this.#line(this.#rest.slice(0, cut), out);
				this.#rest = this.#rest.slice(cut);
			}
		}
		return out;
	}

	/** What is left when the text ends; the next text starts anew. */
	end(): string[] {
		const out: string[] = [];
		this.#line(this.#rest, out);
		this.#rest = '';
		this.#fence = undefined;
		return out;
	}

	#line(line: string, out: string[]): void {
		const mark = /^\s*(```|~~~)/.exec(line)?.[1];
		if (mark && (this.#fence === undefined || this.#fence === mark)) {
			this.#fence = this.#fence === undefined ? mark : undefined;
			return;
		}
		if (this.#fence !== undefined) return;
		const text = speakable(line);
		if (text) out.push(text);
	}
}
