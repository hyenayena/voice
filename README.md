# voice

Speech for the other modules of [yenapi](https://github.com/hyenayena/yenapi): speech to text and text to speech. A service module: it works in yena's background service, one for every window and device, and knows nothing about who uses it. The first user is `pin` (hold a button, speak, hear the answer).

## Providers
Chosen in yena's settings, tab **Voice**, separately for recognition and for speaking; a change applies at once.

| | Local (default) | Gemini | ElevenLabs |
|---|---|---|---|
| Recognition | [Parakeet TDT 0.6B v3](https://huggingface.co/istupakov/parakeet-tdt-0.6b-v3-onnx), 25 European languages, Ukrainian and English among them | `gemini-transcribe-1`, Ukrainian (uk-UA) on its list | `scribe_v3`, Ukrainian on its list |
| Speaking | [liltts](https://huggingface.co/skypro1111/liltts), Ukrainian, voices Siren and Boyd; English words are read in a Ukrainian way | `gemini-3.8-flash-tts`; Ukrainian is not on Google's list of its languages | `eleven_flash_v2_5`, Ukrainian on its list; a voice of your account |
| Needs | about 740 MB of models and 190–220 MB of Python packages; memory while in use: about 0.9 GB, 1.6 GB after a one-minute recording | a Gemini API key | an ElevenLabs API key |
| Your voice and text | stay on this server | go to Google | go to ElevenLabs |

A provider that fails says so; yena never switches to another one by itself. The two sides mix freely, e.g. Gemini hears and ElevenLabs speaks. With cloud providers alone nothing of the local side is needed: no models and no speech process.

## Setup
- **Local**: the Python packages (ONNX Runtime, NumPy, num2words) are named in `yena.json`, and yena installs them with the module. Then once `voice setup`: it downloads the models from Hugging Face, each pinned to one revision and checked by SHA-256.
- **Gemini**: `account add <name> --kind gemini-key`, `account secret <name> key`, `account grant voice`, then choose Gemini in the settings.
- **ElevenLabs**: the same with `--kind elevenlabs-key` (account 0.9.11; with an older one make the kind first: `account kind add elevenlabs-key key:secret!`). The key needs Text to Speech, Speech to Text and Voices (read). `voice voices` lists the voices of your account and `voice voices <id>` chooses one; until then the first of the list that your plan allows speaks, Ukrainian ones before others. The free plan cannot use Voice Library voices through the API, so there it speaks with a voice of your own or a default one; the default voices end on 31 December 2026, and accounts made since March 2026 have none.
- `voice status` says what is chosen, what is missing and why the last request failed (what to do, and the provider's own words; a device shows only the short reason); `voice test` says a phrase and recognises it again.

## Commands (`help voice`)
- `voice status` (safe): the chosen providers and whether they are ready.
- `voice setup` (confirm): download the local models.
- `voice voices [voice]` (confirm): the voices of your ElevenLabs account, or the one to speak with.
- `voice say <text>`, `voice say --file <file>` (confirm): a text as a WAV file among the files of the `files` module, up to 30,000 characters. `--with <provider>` takes another provider for this once.
- `voice hear <file>` (confirm): the words of a recording among the files, up to 30 minutes. 16-bit WAV; other formats when ffmpeg is on the server, which yena's image does not have.
- `voice test [text]` (confirm): text → speech → text with the chosen providers.

## For modules (`src/public.ts`)
`voiceService()` is the service, or undefined where the module is not loaded (a window's own process, before the load). Take it at each use: a reload replaces it. Audio is 16 kHz mono 16-bit little-endian PCM (`VOICE_RATE`).
- `status()`: for `hear` and `speak` the provider, `ready` and the `problem` in words.
- `transcribe(pcm, {signal})`: the text of a recording of at most 120 s, empty when nothing was said.
- `speak(text, {signal})`: the speech in parts as they are made; at most 4000 characters.
- `warm()`: gets the chosen providers ready, for the moment a recording starts.
- `VoiceError`: its message is meant for the user and short; `detail` is the whole reason, for a console. `SpokenText`: Markdown that is still being written → sentences to read aloud, without code blocks.

A module that can do without speech loads this one only when it is installed (`yena.json` marks it `optional`).

## How local speech works
`engine/worker.py` runs in one Python process (the Python with the module's packages, `-I`, without yena's environment): started by the first request, one request at a time, ended after 10 idle minutes to give the memory back. A request without an answer for 2 minutes ends it, and the next one starts it anew. Up to 4 CPU threads.

## Data and logs
`<data>/voice/voice.json` (0600): the settings. `<data>/voice/models/`: the models, left out of exports. Recordings and speech are never written to disk; the log has only lengths and times, never the text.

## Licenses
The module: MIT. `engine/liltts/` and `engine/cut.py`: from [liltts](https://github.com/skypro1111/liltts), Apache-2.0 (`engine/liltts/LICENSE`, `NOTICE`). The models are not in this repository: Parakeet TDT 0.6B v3 by NVIDIA is CC-BY-4.0, the ONNX export is by istupakov; liltts' weights are MIT.
