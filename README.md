# voice

Speech for the other modules of [yenapi](https://github.com/hyenayena/yenapi): speech to text and text to speech. A service module: it works in yena's background service, one for every window and device, and knows nothing about who uses it. The first user is `pin` (hold a button, speak, hear the answer).

## Providers
Chosen in yena's settings, tab **Voice**, separately for recognition and for speaking; a change applies at once.

| | Local (default) | Gemini |
|---|---|---|
| Recognition | [Parakeet TDT 0.6B v3](https://huggingface.co/istupakov/parakeet-tdt-0.6b-v3-onnx), 25 European languages, Ukrainian and English among them | `gemini-transcribe-1` |
| Speaking | [liltts](https://huggingface.co/skypro1111/liltts), Ukrainian, voices Siren and Boyd; English words are read in a Ukrainian way | `gemini-3.8-flash-tts`; Ukrainian is not on Google's list of its languages |
| Needs | about 740 MB of models and 190–220 MB of packages in the image; memory while in use: about 0.9 GB, 1.6 GB after a one-minute recording | a Gemini API key |
| Your voice and text | stay on this server | go to Google |

A provider that fails says so; yena never switches to the other one by itself.

## Setup
- **Local**: the Python packages (ONNX Runtime, NumPy, num2words) come with the image: after `mod install voice` build it again on the server (`./yenapi build`, then `./yenapi rebuild`). Then once `voice setup`: it downloads the models from Hugging Face, each pinned to one revision and checked by SHA-256.
- **Gemini**: `account add <name> gemini-key`, `account secret <name> key`, `account grant voice`, then choose Gemini in the settings.
- `voice status` says what is chosen and what is missing; `voice test` says a phrase and recognises it again.

## Commands (`help voice`)
- `voice status` (safe): the chosen providers and whether they are ready.
- `voice setup` (confirm): download the local models.
- `voice test [text]` (confirm): text → speech → text with the chosen providers.

## For modules (`src/public.ts`)
`voiceService()` is the service, or undefined where the module is not loaded (a window's own process, before the load). Take it at each use: a reload replaces it. Audio is 16 kHz mono 16-bit little-endian PCM (`VOICE_RATE`).
- `status()`: for `hear` and `speak` the provider, `ready` and the `problem` in words.
- `transcribe(pcm, {signal})`: the text of a recording of at most 120 s, empty when nothing was said.
- `speak(text, {signal})`: the speech in parts as they are made; at most 4000 characters.
- `warm()`: gets the chosen providers ready, for the moment a recording starts.
- `VoiceError`: its message is meant for the user. `SpokenText`: Markdown that is still being written → sentences to read aloud, without code blocks.

A module that can do without speech loads this one only when it is installed (`yena.json` marks it `optional`).

## How local speech works
`engine/worker.py` runs in one Python process (`python3 -I`, without yena's environment): started by the first request, one request at a time, ended after 10 idle minutes to give the memory back. A request without an answer for 2 minutes ends it, and the next one starts it anew. Up to 4 CPU threads.

## Data and logs
`<data>/voice/voice.json` (0600): the settings. `<data>/voice/models/`: the models, left out of exports. Recordings and speech are never written to disk; the log has only lengths and times, never the text.

## Licenses
The module: MIT. `engine/liltts/` and `engine/cut.py`: from [liltts](https://github.com/skypro1111/liltts), Apache-2.0 (`engine/liltts/LICENSE`, `NOTICE`). The models are not in this repository: Parakeet TDT 0.6B v3 by NVIDIA is CC-BY-4.0, the ONNX export is by istupakov; liltts' weights are MIT.
