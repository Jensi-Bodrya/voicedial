from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass, field
from datetime import datetime, timezone


OPT_OUT = re.compile(
    r"^\W*(please\s+)?stop(\s+(it|this|now|please))*\W*$"
    r"|^\W*(please\s+)?band karo(\s+(please|yaar|ji))?\W*$"
    r"|\b(stop (calling|phoning|ringing|contacting|(these|the|your|all) calls)"
    r"|(calls?|calling|phone)\s+(karna\s+)?band (karo|kar do|kijiye|karein|karen)"
    r"|unsubscribe|do not (call|phone|ring|contact|disturb)|don['’]?t (call|phone|ring|contact)"
    r"|never (call|phone|ring|contact) (me|us|this number|again)|no more calls|opt out|opt-out"
    r"|remove (me|my number)|take (me|my number) off|mat phone karo|nahi call karna|dnc"
    r"|(call|phone)\s*(mat|na)\s*(karo|karna|kijiye|karein|karen)"
    r"|(dobara|dubara|phir se)\s*(call|phone)\s*(mat|nahi|nahin|na))\b"
    r"|(कॉल|काल|फ़ोन|फोन|call|phone)\s*(मत|ना)\s*(करो|करना|कीजिए|करें|करिए)"
    r"|(दोबारा|दुबारा|फिर से)\s*(कॉल|काल|फ़ोन|फोन|call|phone)\s*(मत|नहीं|ना)"
    r"|(ફોન|કોલ|call|phone)\s*(ના|નહીં|મત)\s*(કરો|કરશો|કરતા)",
    re.I,
)
WRONG_PERSON = re.compile(r"\b(wrong (person|number)|not (the )?(right )?person|galat (number|insaan))\b", re.I)


@dataclass
class FieldState:
    status: str = "PENDING"
    value: object | None = None
    confidence: float = 0.0
    attempts: int = 0
    confirmed: bool = False


@dataclass
class DialogueState:
    call_id: str
    language_profile_id: str
    policy_state: str = "DISCLOSURE"
    field_states: dict[str, FieldState] = field(default_factory=dict)
    turn_count: int = 0
    started_at: str = field(default_factory=lambda: datetime.now(timezone.utc).isoformat())


@dataclass
class Decision:
    action: str
    speech_text: str
    target_field_id: str | None = None
    requires_confirmation: bool = False


DEFAULT_FIELDS = [
    {"id": "satisfaction", "label": "Overall satisfaction", "confirmation": "always"},
    {"id": "issue_resolved", "label": "Was the issue resolved?", "confirmation": "on_low_confidence"},
    {"id": "comment", "label": "Additional feedback", "confirmation": "never"},
]


def initial_state(call_id: str, language_profile_id: str = "en-IN") -> DialogueState:
    return DialogueState(
        call_id=call_id,
        language_profile_id=language_profile_id,
        field_states={f["id"]: FieldState() for f in DEFAULT_FIELDS},
    )


def decide_turn(state: DialogueState, caller_text: str | None = None, max_turns: int = 18) -> Decision:
    if caller_text:
        state.turn_count += 1
        if OPT_OUT.search(caller_text):
            state.policy_state = "OPTED_OUT"
            return Decision("OPT_OUT", "Understood. I will not call you again about this. Thank you, goodbye.")
        if WRONG_PERSON.search(caller_text):
            state.policy_state = "ENDING"
            return Decision("END_CALL", "Sorry for the mix-up. I will end this call. Goodbye.")

    if state.policy_state == "DISCLOSURE":
        state.policy_state = "ACTIVE"
        return Decision(
            "ACKNOWLEDGE",
            "Hello, this is an AI assistant calling on behalf of your service team. This call may be recorded. You can ask me to stop at any time. Do you have a minute for brief feedback?",
        )

    if state.turn_count >= max_turns:
        state.policy_state = "ENDING"
        return Decision("END_CALL", "Thank you for your time. Goodbye.")

    if caller_text:
        fs = state.field_states["satisfaction"]
        rating = _rating(caller_text)
        if fs.status == "NEEDS_CONFIRMATION":
            # A new or corrected rating ("no, four") is read back before any yes/no can confirm it.
            if rating is not None and rating != fs.value:
                fs.value = rating
                return _confirm_satisfaction(rating)
            intent = classify_confirmation(caller_text)
            if intent == "yes":
                fs.confirmed = True
                fs.status = "CONFIRMED"
            elif intent == "no":
                fs.value = None
                fs.status = "ASKED"
                fs.attempts += 1
                return Decision("ASK_FIELD", "Sorry about that. On a scale of one to five, how satisfied were you overall?", "satisfaction")
            else:
                return _confirm_satisfaction(fs.value)
        elif rating is not None and not fs.confirmed:
            fs.value = rating
            fs.status = "NEEDS_CONFIRMATION"
            return _confirm_satisfaction(rating)

    if all(s.status in {"CONFIRMED", "CAPTURED", "SKIPPED"} for s in state.field_states.values() if s is state.field_states.get("satisfaction") or s is state.field_states.get("issue_resolved")):
        if state.field_states["satisfaction"].confirmed and state.field_states["issue_resolved"].status != "PENDING":
            state.policy_state = "ENDING"
            return Decision("END_CALL", "Thank you, that is everything I needed. Goodbye.")

    if state.field_states["satisfaction"].status in {"PENDING", "ASKED"}:
        state.field_states["satisfaction"].status = "ASKED"
        state.field_states["satisfaction"].attempts += 1
        return Decision("ASK_FIELD", "On a scale of one to five, how satisfied were you overall?", "satisfaction")

    if state.field_states["issue_resolved"].status in {"PENDING", "ASKED"}:
        # Only an answer to the resolved question counts; the "haan" that confirmed the rating does not.
        asked = state.field_states["issue_resolved"].status == "ASKED"
        if asked and caller_text and re.search(r"\b(no|nahi|not resolved)\b", caller_text, re.I):
            state.field_states["issue_resolved"].value = False
            state.field_states["issue_resolved"].status = "CAPTURED"
        elif asked and caller_text and re.search(r"\b(yes|resolved|haan)\b", caller_text, re.I):
            state.field_states["issue_resolved"].value = True
            state.field_states["issue_resolved"].status = "CAPTURED"
        else:
            state.field_states["issue_resolved"].status = "ASKED"
            return Decision("ASK_FIELD", "Was the issue resolved? Please say yes or no.", "issue_resolved")

    if state.field_states["comment"].status == "PENDING":
        state.field_states["comment"].status = "ASKED"
        return Decision("ASK_FIELD", "Any additional feedback you would like to share?", "comment")

    if caller_text and state.field_states["comment"].status == "ASKED":
        state.field_states["comment"].value = caller_text
        state.field_states["comment"].status = "CAPTURED"
        state.policy_state = "ENDING"
        return Decision("END_CALL", "Thank you for your time. Goodbye.")

    state.policy_state = "ENDING"
    return Decision("END_CALL", "Thank you. Goodbye.")


def _confirm_satisfaction(rating: object) -> Decision:
    return Decision(
        "CONFIRM_VALUE",
        f"Just to confirm, overall satisfaction is {rating}. Is that right?",
        target_field_id="satisfaction",
        requires_confirmation=True,
    )


# Mirrors packages/domain/src/confirmation.ts: negation wins so "theek nahi hai" is never a yes.
_AGREEMENT_IDIOMS = (
    "no problem",
    "koi baat nahi",
    "koi baat nahin",
    "koi dikkat nahi",
    "koi dikkat nahin",
    "koi problem nahi",
    "bilkul",
    "sahi hai",
)
_NEGATION_WORDS = {"no", "nope", "nah", "not", "wrong", "galat", "nahi", "nahin", "nai", "mat", "नहीं", "गलत"}
_AFFIRMATION_WORDS = {
    "yes", "yeah", "yep", "yup", "correct", "right", "haan", "han", "ha", "ji", "theek", "thik", "sahi", "ok", "okay",
    "हाँ", "हां", "जी", "ठीक", "सही",
}


def normalize_spoken_text(text: str) -> str:
    cleaned = "".join(ch if ch.isalnum() or ch.isspace() or unicodedata.category(ch).startswith("M") else " " for ch in text.lower())
    return " ".join(cleaned.split())


def classify_confirmation(text: str) -> str:
    normalized = normalize_spoken_text(text)
    if not normalized:
        return "unclear"
    padded = f" {normalized} "
    if any(f" {idiom} " in padded for idiom in _AGREEMENT_IDIOMS):
        return "yes"
    words = normalized.split(" ")
    if words[0] == "na" or any(w in _NEGATION_WORDS for w in words):
        return "no"
    if any(w in _AFFIRMATION_WORDS for w in words):
        return "yes"
    return "unclear"


def _rating(text: str) -> int | None:
    words = {"one": 1, "two": 2, "three": 3, "four": 4, "five": 5}
    m = re.search(r"\b([1-5]|one|two|three|four|five)\b", text, re.I)
    if not m:
        return None
    token = m.group(1).lower()
    return words.get(token, int(token) if token.isdigit() else None)
