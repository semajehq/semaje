"""Language coverage audit: listed (catalog) vs routed (installed engine whose own list has the language).

Says nothing about accuracy: that needs measured speech (semaje-stt evals). Deterministic; no audio, no
network. Reads the installed packages' own language lists and the STT router.

    curl -s http://127.0.0.1:$PORT/api/languages -H "Authorization: Bearer $TOKEN" > api-languages.json
    $STT_VENV/bin/python -I scripts/language_coverage_audit.py ../semaje-stt api-languages.json out/

Writes out/coverage.csv (one row per catalog entry) and out/summary.json. See docs/languages.md.
"""
import csv, json, sys
from collections import Counter
from importlib.metadata import metadata, version
from pathlib import Path

stt_dir, api_json, out_dir = sys.argv[1:4]
sys.path.insert(0, stt_dir)
from semaje_languages import registry, UnknownLanguage          # noqa: E402
from semaje_stt.router import route, DEFAULT_WHISPER_STRONG       # noqa: E402
from omnilingual_asr.models.wav2vec2_llama.lang_ids import supported_langs  # noqa: E402
from faster_whisper.tokenizer import _LANGUAGE_CODES as WHISPER_CODES       # noqa: E402

out = Path(out_dir); out.mkdir(parents=True, exist_ok=True)
api = json.load(open(api_json)); cat = api["languages"]; reg = registry()
omni = set(supported_langs); whisper = set(WHISPER_CODES); avail = set(api["available"])
rows, problems = [], Counter()

def resolves(q):
    try: return reg.resolve(q).code
    except UnknownLanguage: return None
    except Exception as e: return f"ERROR:{type(e).__name__}"

alias_owner = {}
for l in cat:
    for a in [l["code"], *(l.get("aliases") or [])]:
        alias_owner.setdefault(a.lower(), []).append(l["code"])

for l in cat:
    code = l["code"]; e = reg.resolve(code)
    try:
        d = route(e, "auto", avail); engine, sent, why = d.engine, d.language, d.reason
    except Exception as ex:
        engine, sent, why = "none", None, str(ex)
    in_model = (sent in omni) if engine == "omnilingual" else (sent in whisper) if engine == "whisper" else False
    bad_alias = [a for a in (l.get("aliases") or []) if resolves(a) != code]
    shared_alias = [a for a in (l.get("aliases") or []) if len(set(alias_owner[a.lower()])) > 1]
    flags = []
    if engine != "none" and not in_model: flags.append("routed_code_not_in_model_list")
    if bool(e.omnilingual) != (code in omni): flags.append("registry_omnilingual_flag_disagrees_with_model")
    if e.whisper and e.whisper not in whisper: flags.append("whisper_code_unknown_to_whisper")
    if sorted(l["engines"]) != sorted(x for x in ["whisper", "omnilingual"] if (x == "whisper" and e.whisper) or (x == "omnilingual" and e.omnilingual)):
        flags.append("api_engines_disagree_with_registry")
    if bad_alias: flags.append("alias_resolves_elsewhere")
    if l.get("iso1") and resolves(l["iso1"]) not in (code, None): flags.append("iso1_resolves_elsewhere")
    for f in flags: problems[f] += 1
    rows.append({"code": code, "name": l["name"], "routedEngine": engine, "codeSentToEngine": sent,
                 "inEngineLanguageList": in_model, "whisperStrong": bool(e.whisper and e.whisper in DEFAULT_WHISPER_STRONG),
                 "whisperCode": e.whisper or "", "omnilingualFlag": bool(e.omnilingual), "inOmnilingualList": code in omni,
                 "aliases": "|".join(l.get("aliases") or []), "aliasesResolvingElsewhere": "|".join(bad_alias),
                 "aliasesShared": "|".join(shared_alias), "ttsVoicesNow": l["tts"]["voices"],
                 "reason": why, "flags": "|".join(flags)})

with open(out / "coverage.csv", "w", newline="") as f:
    w = csv.DictWriter(f, fieldnames=list(rows[0])); w.writeheader(); w.writerows(rows)
by_engine = Counter(r["routedEngine"] for r in rows)
routed_ok = sum(1 for r in rows if r["routedEngine"] != "none" and r["inEngineLanguageList"])
summary = {
    "catalogEntries": len(cat), "apiSaysAvailableEngines": sorted(avail),
    "routedByEngine": dict(by_engine), "routedToEngineWhoseOwnListHasTheLanguage": routed_ok,
    "noEngine": [r["code"] + " " + r["name"] for r in rows if r["routedEngine"] == "none"],
    "omnilingualModelListSize": len(omni), "omnilingualListNotInCatalog": sorted(omni - {l["code"] for l in cat}),
    "whisperLanguageCount": len(whisper),
    "problemCounts": dict(problems),
    "examples": {k: [r["code"] for r in rows if k in r["flags"]][:15] for k in problems},
    "licenses": {"faster-whisper": f'{version("faster-whisper")} {metadata("faster-whisper").get("License")}',
                 "omnilingual-asr": f'{version("omnilingual-asr")} {metadata("omnilingual-asr").get("License") or metadata("omnilingual-asr").get("License-Expression")}',
                 "semaje-languages": version("semaje-languages")},
    "sharedAliases": sorted({a for l in cat for a in (l.get("aliases") or []) if len(set(alias_owner[a.lower()])) > 1})[:40],
}
json.dump(summary, open(out / "summary.json", "w"), indent=2, ensure_ascii=False)
print(json.dumps(summary, indent=2, ensure_ascii=False)[:6000])
