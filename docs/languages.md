# Languages and accuracy

The language list has **1,693 entries**. That number is a catalog, not a promise
that each one transcribes well. This page separates three things and never uses
one as evidence for another:

| | What it means | Count (default install: Whisper + `omniASR_CTC_300M_v2`) |
|---|---|---|
| **Listed** | An entry in the shared registry | 1,693 |
| **Routed** | Requests go to an installed engine whose own language list includes it | 1,674 (1,642 Omnilingual, 32 Whisper) |
| **Measured** | Transcription accuracy reproduced on real, licensed speech | a handful, below |

The 19 listed-but-not-routed entries come only from the MMS-TTS voice list
(for example `ara_Arab`, `sqi_Latn`, `azj_Latn`, `zlm_Latn`, `kxv_Latn`). No
recognition engine knows them, and the STT service refuses them with a clear
error rather than guessing. Several duplicate a routed entry: use `arb_Arab`
(Arabic), `als_Latn` (Albanian), `aze_Latn` (Azerbaijani) or `zsm_Latn` (Malay).

Two facts limit what "routed" says:

- **The default Omnilingual model ignores the language.** `omniASR_CTC_300M_v2` is
  a CTC model; the language you pick only decides the engine, not the decoding
  (`omnilingual_asr` pipeline: "ignored when performing inference with CTC"). A
  routed language is one in the model's training list, nothing more. The LLM
  variants (`omniASR_LLM_*`) do take the language as a hint; they are not
  installed by default.
- **The Whisper "strong" list assumes large models.** It comes from Whisper
  large-v2/v3 results. The default CPU install runs Whisper `base`, which is much
  less accurate on the same languages. Measure before relying on it.

Speech synthesis: the registry lists about 1,100 languages with some voice, but
a language only has read-aloud on a server when a voice for it is installed and
its license is allowed there. `/api/languages` reports that (`tts.voices`), and
`tts.catalog` the voices that could be installed.

Reproduce the counts with `scripts/language_coverage_audit.py` (usage in its header).

## How a language is handled

Every request names a language in any common form (`sw`, `swa`, `swh_Latn`,
`sw-KE`, `Swahili`, `Kiswahili`) or leaves it on auto-detect. The shared
registry ([semaje-languages](https://github.com/semajehq/semaje-languages)) resolves it to one canonical code
(`swh_Latn`), and the STT service routes it:

```
language given?
├─ yes ─ Whisper handles it well? (≤ ~15% WER on FLEURS) ── yes → Whisper
│                                                         └ no  → Omnilingual ASR
└─ no  ─ Whisper language ID, confident and a strong language? ── yes → Whisper
                                                                └ no  → Omnilingual ASR
translation to English → always Whisper
```

The "strong" list (`STT_WHISPER_STRONG`) defaults to: English, Spanish, Italian,
Portuguese, German, Japanese, Russian, Polish, French, Catalan, Dutch, Turkish,
Korean, Ukrainian, Indonesian, Swedish, Vietnamese, Czech, Finnish, Norwegian,
Danish, Greek, Romanian, Hungarian, Malay, Chinese, Galician, Slovak, Bulgarian,
and Croatian. Users can force an engine per request (`engine=whisper|omnilingual`)
or per deployment (`STT_ROUTING`).

| | Whisper | Omnilingual ASR |
|---|---|---|
| Languages | 99 | 1,672 |
| Timestamps | word-level | segment-level (silence-chunked, ≤30 s) |
| Confidence scores | yes | no |
| Translate to English | yes | no |
| License | MIT | Apache-2.0 |

## Measured accuracy

Read these as small spot checks, not general accuracy: each row is a few
utterances of read speech, on the smallest models. A language not in a table
has not been measured.

Google FLEURS test set (CC-BY-4.0), 5 utterances per language, **smallest
models on a laptop CPU** (Apple M4): Whisper `base` int8 and
`omniASR_CTC_300M_v2`. CER is character error rate, the fairer metric for
agglutinative and non-Latin languages.

| Language | Served by | CER | WER | Whisper-only CER | Speed (RTF) |
|---|---|---|---|---|---|
| English | Whisper | 2.8% | 7.9% | 2.8% | 0.20 |
| Swahili | Omnilingual | 4.9% | 22.4% | 24.3% | 0.09 |
| Luganda | Omnilingual | 4.9% | 46.5% | not supported | 0.15 |
| Luo (Dholuo) | Omnilingual | 6.9% | 40.3% | not supported | 0.23 |
| Amharic | Omnilingual | 11.6% | 35.3% | 148% | 0.10 |
| Yoruba | Omnilingual | 26.1% | 69.0% | 51.5% | 0.11 |

RTF below 1.0 means faster than real time. Larger models are substantially more
accurate. On a GPU, use Whisper `large-v3-turbo` and `omniASR_LLM_1B_v2` (or
`_3B_v2` / `_7B_v2`); the LLM variants also accept the language as a hint.
Yoruba's tone marks are the hardest case for the smallest model; the LLM cards
handle them far better.

Reproduce, or test your own languages:

```bash
# in semaje-stt, with the service running
make eval-fleurs ARGS="--langs sw_ke,yo_ng,am_et,luo_ke,lg_ug,ha_ng,zu_za --n 10 --engines auto,whisper"
```

The eval fails if any language regresses past `semaje_stt/evals/fleurs_thresholds.json` in semaje-stt,
or if `auto` ever does worse than forced Whisper on a language where both ran.

## Kikuyu and Dholuo

Measured on Google WAXAL test recordings (identical 40 clips per engine; rows
whose audio doesn't match the script excluded):

| Language | Omnilingual CTC-300M (default) | MMS-1b-all (opt-in, non-commercial) |
|---|---|---|
| Kikuyu | CER 21.4%, WER 86.1% | CER 19.1%, WER 57.1% |
| Dholuo | CER 10.7%, WER 47.6% | CER 10.0%, WER 37.3% |

MMS-1b-all is the ASR C-elo Labs uses for Kikuyu; its language adapters keep
output in the right orthography. Enable it with `STT_ALLOW_NONCOMMERCIAL=true`
(weights are CC-BY-NC-4.0); it then serves only `STT_MMS_LANGUAGES`.

For speech output, [semaje-tts](https://github.com/semajehq/semaje-tts) can
train commercially usable Kikuyu and Dholuo voices from WAXAL (`training/`).

## Choosing models

| Hardware | Whisper | Omnilingual | Notes |
|---|---|---|---|
| CPU, 8 GB | `base` | `omniASR_CTC_300M_v2` | default; everything faster than real time |
| CPU, 16 GB | `small` | `omniASR_CTC_1B_v2` | better accuracy, ~2× slower |
| GPU 8 GB | `large-v3-turbo` | `omniASR_LLM_1B_v2` | workstation profile |
| GPU 16 GB+ | `large-v3` | `omniASR_LLM_3B_v2` | server profile |
| GPU 24 GB+ | `large-v3` | `omniASR_LLM_7B_v2` | highest accuracy for low-resource languages |

Switch models live in **Platform → Model workshop**, or with
`STT_WHISPER_MODEL` / `STT_OMNILINGUAL_MODEL`.

## Text-to-speech coverage

| Source | Languages | License | Enabled |
|---|---|---|---|
| Piper | 58 locales, incl. Nepali, Hindi, Bengali, Urdu, Kurdish, Telugu, Malayalam | GPL-3.0 engine; dataset license per voice | default (voices must be installed) |
| Piper, non-commercial datasets | incl. Swahili (`sw_CD-lanfrica-medium`: "non-profit, educational, and public benefit purposes") | per voice | `TTS_ALLOW_NONCOMMERCIAL=true` |
| MMS-TTS | ~1,100, incl. Kikuyu, Yoruba, Amharic, Hausa, Luganda, Somali, Kinyarwanda, Tigrinya, Akan, Ewe | **CC-BY-NC-4.0** (non-commercial) | `TTS_ALLOW_NONCOMMERCIAL=true` |
| Custom voices | anything you train | yours | drop files in `TTS_CUSTOM_VOICE_DIR` |

Intelligibility, measured by synthesizing a sentence and recognizing it with the
STT service (CER):

| Language | Voice | CER |
|---|---|---|
| Kikuyu | MMS-TTS | 4.5% |
| Swahili | Piper `sw_CD-lanfrica-medium` | 5.7% |
| English | Piper `en_GB-cori-high` | 7.1% |
| Yoruba | MMS-TTS | 7.1% |
| Nepali | Piper `ne_NP-chitwan-medium` | 9.1% |
| French | Piper `fr_FR-mls-medium` | 17.0% |
| Amharic | MMS-TTS | 18.2% |

**Known gap.** No open voice exists yet for Igbo, Zulu, Xhosa, Wolof, or Luo:
recognition is routed (see the measured tables for what has been checked), speech
output does not exist. With the default commercial-safe settings there is also no
Swahili or Kikuyu voice: Swahili's Piper voice and every MMS-TTS voice need
`TTS_ALLOW_NONCOMMERCIAL=true`. Training a Piper voice needs about
an hour of clean, consented, single-speaker recordings; add it as a custom voice
(`<id>.onnx`, `<id>.onnx.json`, and `<id>.semaje.json` naming the language)
and semaje uses it automatically.

## Improving accuracy for your domain

- **Glossary**: Library → Glossary maps frequent misrecognitions (names,
  products, local terms) to the right spelling on every transcript.
- **Name the language** instead of auto-detect for short or code-switched audio.
- **`enhance`** (noise reduction + loudness) for field and phone recordings.
- **Bigger models** (above) are the single largest lever.
