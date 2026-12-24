#!/usr/bin/env python3
"""Persistent faster-whisper transcription sidecar.

Loads the Whisper model ONCE and then serves transcription requests over
stdin/stdout as JSON lines, so the GPU inference worker can verify that each
synthesized chunk actually contains the words it was given (catching the cases
where GPT-SoVITS silently skips or cuts off words). Spawning a fresh python +
reloading the model per chunk would be far too slow for long medical passages,
hence a long-lived process.

Protocol
--------
Startup:   prints a single line ``{"ready": true}`` once the model is loaded
           (or ``{"ready": false, "error": "..."}`` and exits non-zero).
Request:   one JSON object per line on stdin: ``{"id": "<str>", "path": "<wav>"}``
Response:  one JSON object per line on stdout: ``{"id": "<str>", "text": "..."}``
           or ``{"id": "<str>", "error": "..."}``.

All diagnostic output goes to stderr so stdout stays a clean JSON-line channel.
"""

import json
import math
import os
import re
import sys


def log(message):
    print(f"[transcription_server] {message}", file=sys.stderr, flush=True)


def build_model(model_size=None):
    from faster_whisper import WhisperModel

    if model_size is None:
        model_size = os.environ.get("TRANSCRIPTION_MODEL", "small")
    requested_device = os.environ.get("TRANSCRIPTION_DEVICE", "auto")
    compute_type = os.environ.get("TRANSCRIPTION_COMPUTE", "int8")

    # device="auto" picks cuda when available; fall back to cpu if cuda init fails
    # so verification degrades gracefully instead of taking the whole worker down.
    attempts = []
    if requested_device in ("auto", "cuda"):
        attempts.append(("cuda", compute_type))
    attempts.append(("cpu", "int8"))

    last_error = None
    for device, compute in attempts:
        try:
            model = WhisperModel(model_size, device=device, compute_type=compute)
            log(f"loaded model={model_size} device={device} compute={compute}")
            return model
        except Exception as exc:  # noqa: BLE001 - report and try next device
            last_error = exc
            log(f"failed to load on device={device}: {exc}")
    raise last_error if last_error else RuntimeError("could not load Whisper model")


ARPABET_TO_IPA = {
    "AA": "ɑ", "AE": "æ", "AH": "ʌ", "AO": "ɔ", "AW": "aʊ", "AY": "aɪ",
    "B": "b", "CH": "tʃ", "D": "d", "DH": "ð", "EH": "ɛ",
    "EY": "eɪ", "F": "f", "G": "ɡ", "HH": "h", "IH": "ɪ", "IY": "i",
    "JH": "dʒ", "K": "k", "L": "l", "M": "m", "N": "n", "NG": "ŋ",
    "OW": "oʊ", "OY": "ɔɪ", "P": "p", "R": "ɹ", "S": "s", "SH": "ʃ",
    "T": "t", "TH": "θ", "UH": "ʊ", "UW": "u", "V": "v", "W": "w",
    "Y": "j", "Z": "z", "ZH": "ʒ",
}


def arpabet_to_ipa(arpabet):
    phones = []
    for raw in str(arpabet or "").upper().split():
        phone = re.sub(r"[012]$", "", raw)
        stress = raw[-1] if raw and raw[-1] in "012" else ""
        # Preserve the stress distinctions that materially change the IPA token.
        # The wav2vec2-espeak vocabulary does not contain American /ɝ/ at all:
        # eSpeak emits /ɚ/ for unstressed ER0 and /ɜː/ for stressed ER1/ER2.
        # Likewise, unstressed AH0 is schwa rather than the stressed STRUT vowel.
        if phone == "ER":
            ipa = "ɚ" if stress == "0" else "ɜː"
        elif phone == "AH":
            ipa = "ə" if stress == "0" else "ʌ"
        else:
            ipa = ARPABET_TO_IPA.get(phone)
        if not ipa:
            raise ValueError(f"unsupported ARPAbet phone: {raw}")
        phones.append(ipa)
    if not phones:
        raise ValueError("empty ARPAbet pronunciation")
    # This model's vocabulary contains whole IPA phones (including diphthongs
    # such as aɪ/eɪ), so retain token boundaries instead of concatenating them.
    return " ".join(phones)


def edit_similarity(expected, observed):
    a = list(str(expected or "").replace(" ", ""))
    b = list(str(observed or "").replace(" ", ""))
    if not a:
        return 0.0
    previous = list(range(len(b) + 1))
    for i, left in enumerate(a, 1):
        current = [i]
        for j, right in enumerate(b, 1):
            current.append(min(
                current[-1] + 1,
                previous[j] + 1,
                previous[j - 1] + (left != right),
            ))
        previous = current
    return max(0.0, 1.0 - previous[-1] / max(len(a), len(b), 1))


def reply(message):
    """Send one reply line as strict JSON.

    An impossible alignment scores -inf, which json.dumps writes as -Infinity. The
    worker cannot parse that, so the reply was lost and its sentence hung for minutes.
    """
    def finite(value):
        if isinstance(value, float) and not math.isfinite(value):
            return None
        if isinstance(value, dict):
            return {key: finite(item) for key, item in value.items()}
        if isinstance(value, (list, tuple)):
            return [finite(item) for item in value]
        return value

    print(json.dumps(finite(message), allow_nan=False), flush=True)


def ctc_viterbi_alignment(log_probs, target_ids, blank_id):
    """Align a fixed phone sequence monotonically and expose per-phone evidence."""
    import torch

    if not target_ids or log_probs.ndim != 2 or log_probs.shape[0] < 1:
        return {"score": float("-inf"), "coverage": 0.0, "phones": []}
    extended = [blank_id]
    for token in target_ids:
        extended.extend([token, blank_id])
    states = len(extended)
    previous = torch.full((states,), float("-inf"), device=log_probs.device)
    previous[0] = log_probs[0, blank_id]
    if states > 1:
        previous[1] = log_probs[0, extended[1]]
    backpointers = [torch.full((states,), -1, dtype=torch.long, device=log_probs.device)]
    for frame in range(1, log_probs.shape[0]):
        current = torch.full((states,), float("-inf"), device=log_probs.device)
        frame_backpointers = torch.full((states,), -1, dtype=torch.long, device=log_probs.device)
        for state, token in enumerate(extended):
            source_states = [state]
            if state > 0:
                source_states.append(state - 1)
            if state > 1 and token != blank_id and token != extended[state - 2]:
                source_states.append(state - 2)
            choices = torch.stack([previous[source] for source in source_states])
            best_choice = int(torch.argmax(choices).item())
            current[state] = choices[best_choice] + log_probs[frame, token]
            frame_backpointers[state] = source_states[best_choice]
        previous = current
        backpointers.append(frame_backpointers)

    final_states = [states - 1] if states == 1 else [states - 1, states - 2]
    final_values = torch.stack([previous[state] for state in final_states])
    final_choice = int(torch.argmax(final_values).item())
    final_state = final_states[final_choice]
    final = final_values[final_choice]
    if not torch.isfinite(final):
        return {"score": float("-inf"), "coverage": 0.0, "phones": []}

    state_path = [final_state]
    state = final_state
    for frame in range(log_probs.shape[0] - 1, 0, -1):
        state = int(backpointers[frame][state].item())
        if state < 0:
            return {"score": float("-inf"), "coverage": 0.0, "phones": []}
        state_path.append(state)
    state_path.reverse()

    phones = []
    visited = 0
    for target_index, token_id in enumerate(target_ids):
        token_state = target_index * 2 + 1
        frames = [frame for frame, aligned_state in enumerate(state_path) if aligned_state == token_state]
        if not frames:
            phones.append({"tokenId": token_id, "startFrame": None, "endFrame": None, "confidence": 0.0})
            continue
        visited += 1
        confidence = float(log_probs[frames, token_id].exp().mean().item())
        phones.append({
            "tokenId": token_id,
            "startFrame": frames[0],
            "endFrame": frames[-1],
            "confidence": round(confidence, 4),
        })
    confidences = [phone["confidence"] for phone in phones]
    return {
        "score": float(final.item() / max(1, log_probs.shape[0])),
        "coverage": visited / max(1, len(target_ids)),
        "minPhoneConfidence": min(confidences) if confidences else 0.0,
        "meanPhoneConfidence": sum(confidences) / max(1, len(confidences)),
        "phones": phones,
    }


def ctc_viterbi_score(log_probs, target_ids, blank_id):
    """Backward-compatible normalized score helper."""
    return ctc_viterbi_alignment(log_probs, target_ids, blank_id)["score"]


def crop_passes(score, min_ctc, min_similarity, min_phone_confidence=0.0):
    return (
        score["ctcScore"] >= min_ctc
        and score["similarity"] >= min_similarity
        and score.get("alignmentCoverage", 1.0) >= 1.0
        and score.get("minPhoneConfidence", 1.0) >= min_phone_confidence
    )


def classify_phoneme_scores(
    crop_scores, min_ctc, min_similarity, reject_ctc, reject_similarity,
    terminal=False, min_phone_confidence=0.0,
):
    """Return pass/reject/uncertain using agreement across nearby word crops."""
    if not crop_scores:
        return "uncertain"
    passing = [
        score for score in crop_scores
        if crop_passes(score, min_ctc, min_similarity, min_phone_confidence)
    ]
    if terminal:
        # Timestamp paddings share one Whisper alignment and are correlated evidence.
        # A terminal approval also needs an independently speech-end-anchored crop.
        timestamp_pass = any(score.get("family") == "timestamp" for score in passing)
        endpoint_pass = any(score.get("family") == "speech_end" for score in passing)
        if timestamp_pass and endpoint_pass:
            return "pass"
        if all(score["ctcScore"] <= reject_ctc for score in crop_scores) and all(
            score["similarity"] <= reject_similarity for score in crop_scores
        ):
            return "reject"
        return "uncertain"
    required_passes = 2 if len(crop_scores) >= 3 else len(crop_scores)
    if len(passing) >= required_passes:
        return "pass"
    if all(score["ctcScore"] <= reject_ctc for score in crop_scores) and all(
        score["similarity"] <= reject_similarity for score in crop_scores
    ):
        return "reject"
    return "uncertain"


def build_phoneme_verifier():
    import torch
    from transformers import AutoModelForCTC, AutoProcessor

    model_name = os.environ.get("PHONEME_MODEL", "facebook/wav2vec2-lv-60-espeak-cv-ft")
    requested_device = os.environ.get("PHONEME_DEVICE", "auto")
    device = "cuda" if requested_device == "auto" and torch.cuda.is_available() else requested_device
    if device not in ("cpu", "cuda"):
        device = "cpu"
    processor = AutoProcessor.from_pretrained(model_name)
    model = AutoModelForCTC.from_pretrained(model_name)
    try:
        model.to(device)
    except Exception as exc:  # noqa: BLE001 - a busy/incompatible GPU can still use CPU
        if device != "cuda":
            raise
        log(f"failed to load phoneme model on cuda, falling back to cpu: {exc}")
        device = "cpu"
        model.to(device)
    model.eval()
    log(f"loaded phoneme model={model_name} device={device}")
    return {"processor": processor, "model": model, "device": device, "name": model_name}


def detect_speech_end(waveform, sample_rate):
    """Estimate the final voiced frame independently of ASR word timestamps."""
    frame_size = max(1, int(sample_rate * 0.02))
    usable = (waveform.numel() // frame_size) * frame_size
    if usable == 0:
        return waveform.shape[-1] / sample_rate
    frames = waveform[:usable].reshape(-1, frame_size)
    rms = frames.square().mean(dim=1).sqrt()
    peak = float(rms.max().item()) if rms.numel() else 0.0
    threshold = max(0.003, peak * 0.08)
    voiced = (rms >= threshold).nonzero(as_tuple=False).flatten()
    if voiced.numel() == 0:
        return waveform.shape[-1] / sample_rate
    return min(waveform.shape[-1] / sample_rate, (int(voiced[-1].item()) + 1) * frame_size / sample_rate)


def verify_phonemes(path, start, end, arpabet, state, terminal=False):
    import torch
    import torchaudio

    if state.get("failed"):
        return {"ok": False, "inconclusive": True, "reason": state.get("error", "phoneme model unavailable")}
    if state.get("verifier") is None:
        try:
            state["verifier"] = build_phoneme_verifier()
        except Exception as exc:  # noqa: BLE001
            state["failed"] = True
            state["error"] = str(exc)
            log(f"phoneme model unavailable: {exc}")
            return {"ok": False, "inconclusive": True, "reason": str(exc)}

    verifier = state["verifier"]
    expected_ipa = arpabet_to_ipa(arpabet)
    waveform, sample_rate = torchaudio.load(path)
    waveform = waveform.mean(dim=0)
    if sample_rate != 16000:
        waveform = torchaudio.functional.resample(waveform, sample_rate, 16000)
        sample_rate = 16000

    processor = verifier["processor"]
    model = verifier["model"]
    device = verifier["device"]
    tokenizer = processor.tokenizer
    # The target is already IPA from the saved ARPAbet entry. Convert the explicit
    # phone tokens directly so the tokenizer cannot run grapheme-to-phoneme over
    # IPA a second time or collapse a diphthong into the wrong symbols.
    target_tokens = expected_ipa.split()
    target_ids = tokenizer.convert_tokens_to_ids(target_tokens)
    unk_id = getattr(tokenizer, "unk_token_id", None)
    if not target_ids or (unk_id is not None and unk_id in target_ids):
        return {
            "ok": False,
            "inconclusive": True,
            "decision": "uncertain",
            "reason": "expected phones are outside phoneme model vocabulary",
            "expected": expected_ipa,
            "observed": "",
        }
    blank_id = model.config.pad_token_id
    if blank_id is None:
        blank_id = tokenizer.pad_token_id
    if blank_id is None:
        blank_id = 0

    raw_paddings = os.environ.get("PHONEME_SPAN_PADDINGS_SEC", "0.02,0.05,0.08")
    try:
        paddings = sorted({max(0.0, float(value.strip())) for value in raw_paddings.split(",") if value.strip()})
    except ValueError:
        paddings = [0.02, 0.05, 0.08]
    if not paddings:
        paddings = [0.05]

    duration = waveform.shape[-1] / sample_rate
    crop_specs = [
        ("timestamp", padding, max(0.0, float(start) - padding), min(duration, float(end) + padding))
        for padding in paddings
    ]
    if terminal:
        speech_end = detect_speech_end(waveform, sample_rate)
        timestamp_duration = min(1.5, max(0.18, float(end) - float(start)))
        endpoint_paddings = sorted({0.0, paddings[len(paddings) // 2], paddings[-1]})
        crop_specs.extend([
            (
                "speech_end",
                padding,
                max(0.0, speech_end - timestamp_duration - padding),
                min(duration, speech_end + min(0.02, padding)),
            )
            for padding in endpoint_paddings
        ])

    crop_scores = []
    seen_spans = set()
    for family, padding, clip_start, clip_end in crop_specs:
        if clip_end <= clip_start:
            continue
        span_key = (family, round(clip_start, 4), round(clip_end, 4))
        if span_key in seen_spans:
            continue
        seen_spans.add(span_key)
        clip = waveform[int(clip_start * sample_rate):math.ceil(clip_end * sample_rate)]
        inputs = processor(clip.numpy(), sampling_rate=16000, return_tensors="pt")
        input_values = inputs.input_values.to(device)
        with torch.no_grad():
            logits = model(input_values).logits[0]
        log_probs = torch.log_softmax(logits.float(), dim=-1)
        predicted_ids = torch.argmax(logits, dim=-1)
        observed_ipa = processor.batch_decode(predicted_ids.unsqueeze(0))[0]
        alignment = ctc_viterbi_alignment(log_probs, target_ids, blank_id)
        crop_scores.append({
            "family": family,
            "paddingSec": round(padding, 3),
            "start": round(clip_start, 4),
            "end": round(clip_end, 4),
            "observed": observed_ipa,
            "ctcScore": round(alignment["score"], 4),
            "alignmentCoverage": round(alignment["coverage"], 4),
            "minPhoneConfidence": round(alignment.get("minPhoneConfidence", 0.0), 4),
            "meanPhoneConfidence": round(alignment.get("meanPhoneConfidence", 0.0), 4),
            "phoneAlignment": alignment["phones"],
            "similarity": round(edit_similarity(expected_ipa, observed_ipa), 4),
        })

    if not crop_scores:
        return {"ok": False, "inconclusive": True, "decision": "uncertain", "reason": "invalid phoneme span"}

    min_ctc = float(os.environ.get("PHONEME_MIN_CTC_LOG_PROB", "-3.8"))
    min_similarity = float(os.environ.get("PHONEME_MIN_SIMILARITY", "0.5"))
    reject_ctc = float(os.environ.get("PHONEME_REJECT_MAX_CTC_LOG_PROB", "-5.5"))
    reject_similarity = float(os.environ.get("PHONEME_REJECT_MAX_SIMILARITY", "0.25"))
    min_phone_confidence = float(os.environ.get("PHONEME_MIN_PHONE_CONFIDENCE", "0.015"))
    decision = classify_phoneme_scores(
        crop_scores, min_ctc, min_similarity, reject_ctc, reject_similarity,
        terminal=terminal, min_phone_confidence=min_phone_confidence,
    )
    best = max(
        crop_scores,
        key=lambda score: (
            crop_passes(score, min_ctc, min_similarity, min_phone_confidence),
            score["similarity"],
            score["ctcScore"],
        ),
    )
    return {
        "ok": decision == "pass",
        "inconclusive": decision == "uncertain",
        "decision": decision,
        "expected": expected_ipa,
        "observed": best["observed"],
        "ctcScore": best["ctcScore"],
        "similarity": best["similarity"],
        "alignmentCoverage": best["alignmentCoverage"],
        "minPhoneConfidence": best["minPhoneConfidence"],
        "meanPhoneConfidence": best["meanPhoneConfidence"],
        "phoneAlignment": best["phoneAlignment"],
        "crops": crop_scores,
        "model": verifier["name"],
    }


def main():
    try:
        model = build_model()
    except Exception as exc:  # noqa: BLE001
        reply({"ready": False, "error": str(exc)})
        return 1

    language = os.environ.get("TRANSCRIPTION_LANGUAGE", "en") or None
    reply({"ready": True})

    # Optional heavier model for requests tagged tier="accurate" (Live Full / Queue).
    # Lazy-loaded on first use so startup and the fast paths pay nothing for it; if it
    # fails to load (VRAM, missing download), requests permanently fall back to the
    # default model instead of erroring.
    accurate_size = os.environ.get("TRANSCRIPTION_MODEL_ACCURATE", "")
    default_size = os.environ.get("TRANSCRIPTION_MODEL", "small")
    accurate_state = {"model": None, "failed": accurate_size in ("", default_size)}
    phoneme_state = {"verifier": None, "failed": False, "error": ""}

    def model_for(tier):
        if tier != "accurate" or accurate_state["failed"]:
            return model
        if accurate_state["model"] is None:
            try:
                accurate_state["model"] = build_model(accurate_size)
            except Exception as exc:  # noqa: BLE001
                log(f"accurate model {accurate_size} unavailable, using default: {exc}")
                accurate_state["failed"] = True
                return model
        return accurate_state["model"]

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            request = json.loads(line)
        except json.JSONDecodeError as exc:
            reply({"id": None, "error": f"bad request: {exc}"})
            continue

        request_id = request.get("id")
        path = request.get("path")
        if not path:
            reply({"id": request_id, "error": "missing path"})
            continue

        try:
            operation = request.get("operation", "transcribe")
            if operation == "phoneme_verify":
                result = verify_phonemes(
                    path,
                    request.get("start"),
                    request.get("end"),
                    request.get("arpabet"),
                    phoneme_state,
                    terminal=request.get("terminal") is True,
                )
                reply({"id": request_id, **result})
                continue
            if operation != "transcribe":
                raise ValueError(f"unsupported operation: {operation}")
            tier = request.get("tier")
            beam_env = "TRANSCRIPTION_BEAM_SIZE_ACCURATE" if tier == "accurate" else "TRANSCRIPTION_BEAM_SIZE"
            beam_default = "5" if tier == "accurate" else "1"
            segments, _info = model_for(tier).transcribe(
                path,
                language=language,
                beam_size=int(os.environ.get(beam_env, beam_default)),
                condition_on_previous_text=False,
                # Per-word timing + probability lets the worker spot a word that
                # Whisper "filled in" from context but the audio only said halfway
                # (low probability and/or an implausibly short span) — the
                # clipped-word case plain coverage can't see.
                word_timestamps=True,
            )
            words = []
            text_parts = []
            for segment in segments:
                text_parts.append(segment.text.strip())
                for word in (segment.words or []):
                    words.append({
                        "w": word.word.strip(),
                        "start": round(float(word.start), 3),
                        "end": round(float(word.end), 3),
                        "p": round(float(word.probability), 4),
                    })
            text = " ".join(text_parts).strip()
            reply({"id": request_id, "text": text, "words": words})
        except Exception as exc:  # noqa: BLE001
            reply({"id": request_id, "error": str(exc)})

    return 0


if __name__ == "__main__":
    sys.exit(main())
