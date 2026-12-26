# Pipeline Service — Contract

Pure routing functions between Whisper STT and the LLM. No I/O, no state.

- `needsLlm(task, options) -> boolean` — `transcription` calls the LLM only to
  `polish`; every other task does. Speaker labels come from the speech service.
- `wantsSpeakers(task, options) -> boolean`, `speakerCount(options) -> 1..20 | undefined`:
  what to ask the speech service for.
- `renderPlainTranscript(whisper, options) -> string` — pure-Whisper output;
  `options.timestamps` prefixes `[mm:ss]` per segment. Empty audio →
  `[No speech detected]`. With `options.speakerLabels` and labelled segments, one
  `Speaker 1: …` paragraph per turn; segments without speakers render as plain text.
- `buildTranscriptContext(task, whisper) -> string` — transcript block appended
  to the LLM task prompt. Timing tasks (`subtitles`, `captions`, `chapters`,
  `diarization`, `interview`, `legal`, `lyrics`) get `[HH:MM:SS.mmm --> …]`
  segment lines; others get plain text. Speakers are included when segments have them.
- `formatTimestamp(seconds) -> "HH:MM:SS.mmm"`.

Consumed by `services/jobs` (worker) and `services/api` (sync path).
