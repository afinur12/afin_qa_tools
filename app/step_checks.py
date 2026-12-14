"""Per-step completeness checks shown as icon chips on the execute page.

Four checks per step: step name, expected result, test data (only steps whose
name contains the word "before" are expected to carry data) and screenshot.
The browser recomputes the same states live (static/js/step_checks.js); keep
the two in step, tests/test_step_checks.py checks the "before" rule on both.
"""

import re

BEFORE_STEP = re.compile(r"\bbefore\b", re.I)


def needs_step_data(step_text: str) -> bool:
    return bool(BEFORE_STEP.search(step_text or ""))


def step_checks(step) -> list[dict]:
    """Chips for one step, in display order: kind, ok, na, tip."""
    has_name = bool((step.step_text or "").strip())
    has_expected = bool((step.expected_result or "").strip())
    data_count = sum(1 for item in step.data_items if (item.value or "").strip())
    shot_count = len(step.screenshots)
    wants_data = needs_step_data(step.step_text)

    if not wants_data:
        data_tip = "Test data: not required"
    elif data_count:
        data_tip = f"Test data: {data_count}"
    else:
        data_tip = "Test data: missing (before step)"
    return [
        {"kind": "name", "ok": has_name, "na": False,
         "tip": "Step name" if has_name else "Step name: missing"},
        {"kind": "expected", "ok": has_expected, "na": False,
         "tip": "Expected result" if has_expected else "Expected result: missing"},
        {"kind": "data", "ok": data_count > 0, "na": not wants_data, "tip": data_tip},
        {"kind": "shot", "ok": shot_count > 0, "na": False,
         "tip": f"Screenshots: {shot_count}" if shot_count else "Screenshot: missing"},
    ]
