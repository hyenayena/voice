---
name: voice
description: Read a text aloud into a file, turn a recording into text, and set up yena's speech - recognition and speaking, on this server or through Gemini or ElevenLabs - with the voice console command. Use when the user wants voice on, a different voice, or when speech is not heard, not spoken or slow.
commands: voice
---

# Speech in yena

Console tool: `mcp__yena__run_command`. Recognition and speaking are chosen separately in yena's settings, tab Voice; only
the user changes them there.

- `voice status` first: the chosen providers, what is missing and why the last request failed.
- `voice say "<text>"` or `voice say --file f1`: makes a recording and prints its id. Plain prose, no Markdown. The user is asked.
- `voice hear f1`: the words of a recording. A file on disk gets an id with `files put <path>`. The user is asked.
- Both take `--with local|gemini|elevenlabs` when the user names who should speak or listen; otherwise leave it out.
- `voice test [text]` says a phrase and recognises it again: it shows which of the two sides fails.
- `voice setup` downloads the local models once (about 740 MB). Gemini and ElevenLabs do not need it.
- `voice voices` lists the voices of the user's ElevenLabs account, `voice voices <id>` chooses one.

## Keys for Gemini and ElevenLabs
The user types them, never you: `account add <name> --kind gemini-key` (or `elevenlabs-key`), then
`account secret <name> key` and `account grant voice`.

With the local side the voice and the text stay on this server; with the others they go to that company. Say so before the
user switches.
