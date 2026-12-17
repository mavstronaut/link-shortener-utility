#!/usr/bin/env python3
"""Read ValidatePolicy JSON on stdin; print findings; exit 1 if any are blocking.

Blocking = findingType in {ERROR, SECURITY_WARNING} (SPEC.md §6.3), excluding any
issue codes passed as argv (used to drop findings that are inapplicable to the
document class being validated, e.g. MISSING_RESOURCE on a role trust policy,
which correctly has no Resource element).
"""
import json
import sys

ignore = set(sys.argv[1:])

data = json.load(sys.stdin)
findings = data.get("findings", [])
blocking = [
    f
    for f in findings
    if f.get("findingType") in ("ERROR", "SECURITY_WARNING")
    and f.get("issueCode") not in ignore
]

if not findings:
    print("  (no findings)")
for f in findings:
    ftype = f.get("findingType")
    code = f.get("issueCode")
    details = f.get("findingDetails", "")
    suffix = " (ignored: inapplicable to this document class)" if code in ignore else ""
    print("  [{0}] {1}: {2}{3}".format(ftype, code, details, suffix))

sys.exit(1 if blocking else 0)
