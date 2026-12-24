/** Values pushed from callbacks, read with `for await`; one reader. */
export class Stream<T> implements AsyncIterable<T> {
	#items: T[] = [];
	#ended = false;
	#error: Error | undefined;
	#wake: (() => void) | undefined;

	push(item: T): void {
		if (this.#ended) return;
		this.#items.push(item);
		this.#wake?.();
	}

	end(error?: Error): void {
		if (this.#ended) return;
		this.#ended = true;
		this.#error = error;
		this.#wake?.();
	}

	async *[Symbol.asyncIterator](): AsyncGenerator<T> {
		for (;;) {
			while (this.#items.length > 0) yield this.#items.shift() as T;
			if (this.#ended) {
				if (this.#error) throw this.#error;
				return;
			}
			await new Promise<void>(resolve => {
				this.#wake = resolve;
			});
			this.#wake = undefined;
		}
	}
}
