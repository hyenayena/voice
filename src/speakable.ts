/** What of a chat's Markdown is read aloud: the prose, without code blocks, marks, addresses and pictures. */
export function speakable(md: string): string {
	const out: string[] = [];
	let fence: string | undefined;
	for (const raw of md.split('\n')) {
		const mark = /^\s*(```|~~~)/.exec(raw)?.[1];
		if (mark && (fence === undefined || fence === mark)) {
			fence = fence === undefined ? mark : undefined;
			continue;
		}
		if (fence !== undefined || /^\s*\|?[\s:|-]*-{3,}[\s:|-]*$/.test(raw)) continue;
		const line = raw
			.replace(/^\s*(?:#{1,6}\s+|>\s?|[-*+]\s+(?:\[[ xX]\]\s+)?)/, '')
			.replace(/!\[[^\]]*\]\([^)]*\)/g, '')
			.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
			.replace(/<?\bhttps?:\/\/[^\s>)]+>?/g, '')
			.replace(/`([^`]*)`/g, '$1')
			.replace(/\*\*|__|~~|\*/g, '')
			.replace(/^\s*\|\s*|\s*\|\s*$/g, '')
			.replace(/\s*\|\s*/g, ', ')
			.replace(/[\p{Extended_Pictographic}\u200D\uFE0F\u20E3]/gu, '')
			.replace(/_/g, ' ')
			.replace(/\s+/g, ' ')
			.replace(/\s+([,.?!;:…])/g, '$1')
			.trim();
		if (!/[\p{L}\p{N}]/u.test(line)) continue;
		// A line of its own (a heading, a list item) is a sentence of its own.
		out.push(/[.!?…,;:]["'»”)]*$/.test(line) ? line : `${line}.`);
	}
	return out.join(' ');
}
