import json
import re
import shutil
import subprocess
from pathlib import Path
from types import SimpleNamespace as NS

import pytest

from app.step_checks import needs_step_data, step_checks
from tests.test_execution import _create_testcase

SCRIPT = Path(__file__).resolve().parent.parent / "app" / "static" / "js" / "step_checks.js"
NODE = shutil.which("node")


def make_step(text="Open page", expected="", data=(), shots=0):
    return NS(step_text=text, expected_result=expected,
              data_items=[NS(value=v) for v in data], screenshots=[object()] * shots)


def by_kind(step):
    return {c["kind"]: c for c in step_checks(step)}


def test_everything_present():
    checks = by_kind(make_step("Before login", "ok", ["{}"], 2))
    assert all(c["ok"] for c in checks.values())
    assert checks["shot"]["tip"] == "Screenshots: 2"
    assert checks["data"]["tip"] == "Test data: 1"


def test_missing_parts_are_reported():
    checks = by_kind(make_step("", "  ", [], 0))
    assert [c["ok"] for c in checks.values()] == [False, False, False, False]
    assert checks["expected"]["tip"] == "Expected result: missing"
    assert checks["shot"]["tip"] == "Screenshot: missing"


def test_test_data_only_expected_on_before_steps():
    assert by_kind(make_step("Before the call"))["data"]["na"] is False
    assert by_kind(make_step("Before the call"))["data"]["tip"] == "Test data: missing (before step)"
    assert by_kind(make_step("Call the API"))["data"]["na"] is True
    assert needs_step_data("BEFORE sending") and not needs_step_data("Beforehand") and not needs_step_data("After")


def test_blank_data_items_do_not_count():
    assert by_kind(make_step("Before x", data=["  ", ""]))["data"]["ok"] is False


def test_execute_page_renders_chips(client):
    testcase_id = _create_testcase(client, "SC-1")
    client.post(f"/testcases/{testcase_id}/steps",
                data={"section": "PRECONDITION", "step_text": "Before login", "expected_result": "", "actual_result": ""})
    client.post(f"/testcases/{testcase_id}/steps",
                data={"section": "MAIN", "step_text": "Click", "expected_result": "Done", "actual_result": ""})
    html = client.get(f"/testcases/{testcase_id}/execute").text
    assert html.count("data-step-checks") == 2
    assert 'data-check="data" title="Test data: missing (before step)"' in html
    assert re.search(r'step-check is-data is-na"', html)
    assert re.search(r'step-check is-expected is-ok"', html)
    assert "js/step_checks.js" in html


def node_checks(fields):
    script = (f"const S=require({json.dumps(str(SCRIPT))});"
              f"process.stdout.write(JSON.stringify(S.stepChecks({json.dumps(fields)})));")
    out = subprocess.run([NODE, "-e", script], capture_output=True, text=True, encoding="utf-8", check=True)
    return json.loads(out.stdout)


@pytest.mark.skipif(NODE is None, reason="node is not on PATH")
@pytest.mark.parametrize("text,expected,data,shots", [
    ("Before login", "ok", 1, 2), ("Click", "", 0, 0), ("", "x", 0, 1),
    ("Before", "", 0, 0), ("Beforehand", "x", 1, 0), ("after", "x", 0, 0),
])
def test_js_matches_python(text, expected, data, shots):
    py = by_kind(make_step(text, expected, ["v"] * data, shots))
    js = node_checks({"stepText": text, "expected": expected, "dataCount": data, "shotCount": shots})
    kinds = {"name": "name", "expected": "expected", "data": "data", "shot": "shot"}
    for k in kinds:
        assert (js[k]["ok"], js[k]["na"]) == (py[k]["ok"], py[k]["na"]), k


def test_copy_steps_dialog_is_marked_busy(client):
    testcase_id = _create_testcase(client, "SC-2")
    html = client.get(f"/testcases/{testcase_id}/execute").text
    assert re.search(r'action="/testcases/\d+/steps/copy-to"[^>]*data-busy="Copying…"', html)


def test_import_confirm_form_is_marked_busy():
    template = (Path(__file__).resolve().parent.parent / "app/templates/testcases/import_preview.html").read_text(encoding="utf-8")
    assert re.search(r'import-confirm"\s+data-busy="Importing…"', template)
