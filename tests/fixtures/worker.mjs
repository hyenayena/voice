// The worker's protocol without speech: "stt" answers with the byte count, "tts" with one part per word.
let buf = Buffer.alloc(0);
const send = (head, payload) => {
	process.stdout.write(`${JSON.stringify(payload ? {...head, bytes: payload.length} : head)}\n`);
	if (payload) process.stdout.write(payload);
};
process.stdin.on('data', d => {
	buf = Buffer.concat([buf, d]);
	for (;;) {
		const end = buf.indexOf(10);
		if (end < 0) return;
		const r = JSON.parse(buf.subarray(0, end).toString());
		const bytes = r.bytes ?? 0;
		if (buf.length < end + 1 + bytes) return;
		buf = buf.subarray(end + 1 + bytes);
		if (r.op === 'stt') send({id: r.id, done: true, text: `${bytes} bytes`});
		else if (r.op === 'warm') send({id: r.id, done: true});
		else if (r.text === 'crash') process.exit(3);
		else if (r.text === 'refuse') send({id: r.id, error: 'ValueError'});
		else {
			for (const w of r.text.split(' ')) send({id: r.id}, Buffer.from(`${w}\n`.padEnd(8)));
			send({id: r.id, done: true});
		}
	}
});
process.stdin.on('end', () => process.exit(0));
