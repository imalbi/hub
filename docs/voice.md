# Local voice assistant

Voice is disabled by default. On the Desk, enable the existing assistant first to show **Parla a Hub**. The button or **Ctrl+Shift+Space** starts one local recording, ends it after speech or 30 seconds, transcribes Italian with Whisper and sends one request to the existing assistant. Piper reads the answer aloud (the first 400 characters, then it points to the screen), after any step that did not go through. A typed question stays silent. The shortcut ignores held keys, editable fields and other open dialogs.

## Owner setup

1. Install the project dependencies and make `pw-record`, `pw-play` and `tar` available. The qualified runtime is the pinned `sherpa-onnx-node@1.13.8`, with CPU inference in a worker thread. The 2.x Italian voice path is not qualified.
2. Choose a new absolute model directory outside this repository, with an existing parent. Run `pnpm voice:models --apply /absolute/external/voice-models`. This explicitly downloads the fixed Whisper base, Italian Paola medium and Silero VAD releases, verifies SHA-256 and installs atomically. No models are downloaded at startup or by tests.
3. Merge the following into your local configuration, replacing the two example values. Select a PipeWire **source**, not a speaker sink. Playback follows `@DEFAULT_AUDIO_SINK@`.

```json
{
  "assistant": { "enabled": true },
  "voice": {
    "enabled": true,
    "modelDir": "/path/to/external/voice-models",
    "input": "PipeWire source name"
  }
}
```

Restart the backend yourself after configuration changes. No service or microphone is activated by installing the models. Models remain external to git; the downloaded release locations and checksums are in [the installer](../scripts/voice-models.ts). Upstream notices apply separately: [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx/blob/master/LICENSE), [Whisper](https://github.com/openai/whisper/blob/main/LICENSE), [Silero VAD](https://github.com/snakers4/silero-vad/blob/master/LICENSE) and [Paola model card](https://huggingface.co/rhasspy/piper-voices/blob/main/it/it_IT/paola/medium/MODEL_CARD). The model card identifies the Paola dataset as CC0; retain the notices shipped in each archive.

## Controls and limits

**Fine registrazione** ends capture and processes the current utterance. **Interrompi** or closing the dialog cancels the turn; completed actions remain visible. **Silenzia voce** cancels current work and blocks new voice and text turns until unmuted. Mute is held in memory and resets on backend restart. A turn has a two-minute overall deadline. Only one turn owns audio at a time.

If audio, models or recognition fail, the dialog shows a generic error and leaves an editable text request. Typing never submits automatically: press **Invia richiesta**. The assistant can still answer when speech playback fails. Recording is bounded in memory, with no audio files, transcript Jobs or raw provider diagnostics. The configured assistant provider still receives the recognized request through its existing transport.

Spoken status comes from actual action results, with at most three short labels. Sensitive actions still need the existing on-screen confirmation; speaking a request is not authentication or confirmation. Voice routes accept only local desktop clients, refuse paired devices and agents, and cannot be called as registry tools. There is no Deck microphone button in this slice.

For an optional global **Super+Shift+V** trigger, preview `pnpm desktop:install --voice-shortcut`. It requires `curl`, the default loopback port 4180 and a running backend. Only the owner applies desktop changes with `--apply`. This trigger can start a turn with the dashboard closed; it does not open the dialog. Start from the Desk when visual feedback or confirmation is needed.

Always-on wake detection, room false-wake tests and real microphone/playback accuracy are a separate qualification. Synthetic model round trips and fixture tests do not certify physical audio quality or latency.

## Optional wake detection

Wake detection is a separate opt-in, disabled when `voice.wake` is absent or `enabled` is false. With the assistant and voice enabled, the backend starts detection without a browser connection. An accepted keyword starts the same bounded voice turn as the button. Detection releases the microphone before capture and stays stopped throughout transcription, actions and playback. It recreates its worker and recorder after the turn, discarding prior audio. Mute stops both; unmute starts a fresh detector. Startup or detector failures show the existing generic audio error and do not retry continuously; toggle mute after correcting the external model files, or restart the backend.

The pinned runtime expects the int8 [GigaSpeech 3.3M keyword model](https://k2-fsa.github.io/sherpa/onnx/kws/pretrained_models/) in another external directory: `encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx`, `decoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx`, `joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx` and `tokens.txt`. Provision these explicitly yourself; `voice:models` installs only the manual voice models and startup never downloads anything. <!-- guard-private: allow Public upstream model filenames -->

That directory also needs a `keywords.txt` prepared with upstream BPE tokenization for the selected phrase. Each selected line contains model tokens followed by `@HeyMycroft` (or an alias matching your configured phrase, ignoring spaces and case). The shipped example keywords alone do not provide Hey Mycroft. Follow the model's upstream keyword preparation instructions rather than splitting arbitrary text into characters. Hub accepts only matching lines whose tokens exist in `tokens.txt`, selects at most 16 pronunciations and refuses per-line score/threshold overrides. Missing or invalid phrase data fails closed before microphone capture. A private temporary file contains only the selected tokens and is removed when its worker closes.

Merge this additional object into `voice` in the local configuration:

```json
{
  "wake": {
    "enabled": true,
    "modelDir": "/path/to/external/wake-models",
    "phrase": "Hey Mycroft",
    "threshold": 0.25
  }
}
```

`phrase` defaults to `Hey Mycroft`; `threshold` defaults to `0.25`, between `0` and `1`. Raising the threshold requires stronger keyword evidence. A changed phrase requires its matching upstream-encoded keyword line. Configuration changes take effect on an owner-initiated backend restart. Wake detection does not bypass Sentinel, sensitive-action confirmation or the action registry. It provides no barge-in or continuous conversation.

The backend lifecycle is covered with fake audio. The configured phrase, latency, CPU/RAM use, microphone distance and false wakes still require owner-present physical qualification: 20 keyword attempts, 10 Italian requests and 30 minutes of ordinary room/playback audio. Do not enable unattended capture based on fixture results alone.
