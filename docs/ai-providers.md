# AI providers

AI providers and models are set by a site admin in the web app under
**Admin › AI providers**, not in environment variables. A provider is
Anthropic, OpenAI, or any OpenAI-compatible server (llama-swap, llama.cpp,
vLLM, Ollama, OpenRouter) with a base URL and an optional API key. Keys are
encrypted with `SECRETS_KEY`; changing it means entering them again.

Nothing is processed until an admin has picked the models.

## Running everything locally

Libby needs no cloud account. A typical local setup is one
[llama-swap](https://github.com/mostlygeek/llama-swap) instance that starts
each model on demand:

| Job               | Served by                                                           |
| ----------------- | ------------------------------------------------------------------- |
| Transcription     | [whisper.cpp](https://github.com/ggml-org/whisper.cpp) server       |
| Recaps and world  | llama.cpp with a chat model                                         |
| Ask Libby         | the same, or a smaller chat model                                   |
| Speaker detection | [audio.cpp](https://github.com/0xShug0/audio.cpp) `audiocpp_server` |
| Voice memory      | audio.cpp (optional)                                                |

Add llama-swap once as an OpenAI-compatible provider, with base URL
`http://llama-swap:8080/v1` (or `http://localhost:8080/v1` outside Docker) and
no key, then pick each job's model by its name in llama-swap.

## Jobs

Each job has a default model, and a campaign can override any of them:

- **Recaps and world**: session ledger, recap, title, world updates, recap
  links.
- **Ask Libby**: the chat pane, and answers in Discord.
- **Transcription**: posts each clip to the provider's `/audio/transcriptions`
  endpoint, so it needs an OpenAI-compatible provider.
- **Speaker detection** and **Voice memory**: only for single-microphone
  uploads (below).

A job's thinking setting maps to Anthropic's adaptive thinking effort,
OpenAI's reasoning effort, or a llama.cpp thinking budget for
OpenAI-compatible servers (`none` is 0 tokens, `low` 2048, `medium` 8192,
`high` 16384, `xhigh` 32768, `max` unlimited).

## Single-microphone uploads

Members can upload one recording of the whole table on a campaign's **Upload a
session** page. The worker converts it to 16 kHz mono WAV and sends it to the
**Speaker detection** model, which says who spoke when. Each turn is then
transcribed, and members name each voice on the session's **Who's who** page
before the recap is written. Until a speaker detection model is picked,
uploads wait with an "On hold" notice.

A tested model is `audio-cpp/Nemotron-3-Diarization-GGUF` (NVIDIA Sortformer,
up to eight speakers), set up in audio.cpp with `"task": "diar"` and served
behind llama-swap, for example as `nemotron-3-diar`. No Hugging Face token is
needed. Pick it as the speaker detection model on the same llama-swap provider
that serves Whisper.

Libby posts the WAV to audio.cpp's batch route,
`<base URL>/batches/transcriptions`. llama-swap only routes OpenAI routes
itself, so behind its `/v1` Libby also tries its passthrough,
`/upstream/<model>/v1/batches/transcriptions`. A base URL that already points
at one model (such as `http://llama-swap:8080/upstream/nemotron-3-diar/v1`) or
at audio.cpp directly works too. Last, Libby tries
`<base URL>/audio/transcriptions`, for servers that answer with OpenAI's
`diarized_json`. Where two people talk at once, the overlap goes to whoever
has the longer turn, so nothing is transcribed twice.

**Voice memory** is optional. With a voice memory model, Libby embeds each
detected voice, and Who's who suggests the member whose voice matched in the
campaign's earlier sessions. It uses audio.cpp's speaker task on
`/v1/tasks/run` (llama-swap serves it at `/audioapi/v1/tasks/run`; both are
tried). ReDimNet2+ (`suprim/redimnet2-plus-onnx`, Apache-2.0) works well:
convert it with audio.cpp's `tools/gguf/speaker_encoders_convert.py redimnet`
and serve it with `"task": "spk"`. Without it, voices are matched by hand.

## When a provider can't do the work

Libby holds work instead of failing it. While a session's processing or world
update is held, its page shows an **On hold** notice saying why.

- **Settings Libby can't use**: a job with no model, a transcription model or
  provider that can't transcribe, or a transcription provider that refuses the
  key. Work waits without spending retries and carries on once an admin fixes
  the settings (checked every minute, every five for a refused key). These
  holds never time out.
- **A provider Libby can't reach**: connection refused or reset, DNS failure,
  connect timeout, or a 502, 503, 504 or 521–524. One worker probes the
  provider, from every 30 seconds up to every 10 minutes, and held work
  carries on when it answers.
- **A busy provider**: a 429 twice in a row, or once with `Retry-After`. Work
  waits as long as `Retry-After` says, or 15 seconds up to 3 minutes, then one
  request tries; once it succeeds the held work returns 5 seconds apart, so
  the server isn't met by the whole queue at once.
- **A slow provider**: no answer, or a stalled answer, for
  `AI_REQUEST_TIMEOUT_SECONDS` (default 30 minutes), such as a local model
  loading or reading a long prompt. The work is sent again a minute later
  without spending a retry. After 6 slow answers in a row, each further one
  spends a retry, so a request that hangs the server still fails in the end.
  A clip waits `AI_TRANSCRIPTION_TIMEOUT_SECONDS` (default 5 minutes) plus its
  own length and is held only 3 times in a row, so a whisper server that never
  answers turns clips into gaps within about two hours. Speaker detection
  waits `AI_DIARIZATION_TIMEOUT_SECONDS` (default 4 hours). Ask Libby waits
  `AI_CHAT_TIMEOUT_SECONDS` (default 5 minutes) once, then says her AI service
  is too slow right now.

Work also waits like this while Libby can't reach her object storage; see
`docs/deployment.md`.

Unreachable and busy holds end after `AI_OUTAGE_MAX_HOLD_HOURS` (default 7
days). The work then fails as it would have without the hold: a clip becomes
a gap in the transcript, a session in processing fails, and a world update is
marked failed so the world moves on.

A failed session says Libby couldn't finish it. Only admins can retry failed
work, from the session page's manage menu. **Admin › Failures** lists sessions
in every campaign that failed, finished with gaps in the transcript, stalled
or are held, with the reason, the raw error and a retry, plus any provider
Libby can't reach right now. The header's Admin link counts the ones no admin
has marked handled.
