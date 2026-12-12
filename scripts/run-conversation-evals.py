#!/usr/bin/env python3
"""Offline conversation evaluation against the goal controller.

Scenarios live in packages/test-fixtures and must not call live providers.
"""
from __future__ import annotations

from pathlib import Path
import json
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "apps/realtime/src"))
from realtime.goal import decide_turn, initial_state  # noqa: E402

SCENARIO_PATH = (
    Path(__file__).resolve().parents[1]
    / "packages/test-fixtures/src/conversation-scenarios.json"
)


def load_scenarios() -> list[dict]:
    return json.loads(SCENARIO_PATH.read_text())


def run_scenario(sc: dict) -> tuple[list[str], str]:
    state = initial_state(sc["name"], sc.get("language_profile", "en-IN"))
    last = decide_turn(state)
    actions = [last.action]
    for turn in sc["turns"]:
        caller = turn["caller"] if isinstance(turn, dict) else turn
        last = decide_turn(state, caller)
        actions.append(last.action)
    return actions, last.action


def main() -> int:
    failures = 0
    for sc in load_scenarios():
        actions, final = run_scenario(sc)
        expected_seq = sc.get("expect_action_sequence")
        expected_final = sc.get("expect_final")
        ok = True
        if expected_seq and actions != expected_seq:
            print("FAIL", sc["name"], "sequence", actions, "!=", expected_seq)
            ok = False
        if expected_final and final != expected_final:
            print("FAIL", sc["name"], "final", final, "!=", expected_final)
            ok = False
        if ok:
            print("PASS", sc["name"], final)
        else:
            failures += 1
    print(json.dumps({"failures": failures, "scenarios": len(load_scenarios())}))
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
