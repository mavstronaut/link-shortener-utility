#!/usr/bin/env python3
"""Read `iam simulate-custom-policy` JSON on stdin; assert every action's decision
matches the expected outcome.

argv[1] is the expected outcome: "allowed" or "denied". This catches both
fail-closed policies (a required action that is not allowed under realistic
runtime context) and over-permissive policies (an action that should be denied
but is allowed) — neither of which ValidatePolicy can detect.
"""
import json
import sys

expected = sys.argv[1]
want_allowed = expected == "allowed"

data = json.load(sys.stdin)
results = data.get("EvaluationResults", [])
ok = bool(results)
if not results:
    print("  (no evaluation results)")

for r in results:
    action = r.get("EvalActionName")
    decision = r.get("EvalDecision")
    is_allowed = decision == "allowed"
    match = is_allowed == want_allowed
    print("  {0}: {1} (expect {2}) {3}".format(action, decision, expected, "OK" if match else "MISMATCH"))
    if not match:
        ok = False

sys.exit(0 if ok else 1)
