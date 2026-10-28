"""testcase_search.js pure helpers, executed under Node (skipped without node)."""

import json
import shutil
import subprocess
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parent.parent / "app" / "static" / "js" / "testcase_search.js"
NODE = shutil.which("node")
pytestmark = pytest.mark.skipif(NODE is None, reason="node is not on PATH")

ROW = {"code": "TC-7", "title": "Reload with voucher", "story": "AS-1", "subtask": "BM-1",
       "status": "PASS", "tester": "Dewi", "text": "Open the Zebra menu\nMenu shows quota"}


def call(fn, *args):
    script = (
        f"const S = require({json.dumps(str(SCRIPT))});"
        f"process.stdout.write(JSON.stringify(S.{fn}(...{json.dumps(list(args))})));"
    )
    result = subprocess.run([NODE, "-e", script], capture_output=True, text=True, encoding="utf-8", check=True)
    return json.loads(result.stdout)


def test_terms_split_on_whitespace_and_ignore_case():
    assert call("terms", "  Reload   VOUCHER ") == ["reload", "voucher"]
    assert call("terms", "") == []


def test_every_word_must_match_somewhere():
    assert call("matches", ROW, ["zebra", "voucher"], "", "") is True
    assert call("matches", ROW, ["zebra", "giraffe"], "", "") is False
    assert call("matches", ROW, ["tc-7"], "", "") is True
    assert call("matches", ROW, [], "", "") is True


def test_filters_narrow_the_search():
    assert call("matches", ROW, ["zebra"], "PASS", "") is True
    assert call("matches", ROW, ["zebra"], "FAIL", "") is False
    assert call("matches", ROW, [], "", "Dewi") is True
    assert call("matches", ROW, [], "", "Someone") is False


def test_highlight_marks_search_words_without_changing_the_text():
    pieces = call("highlight", "Reload with Voucher", ["voucher", "re"])
    assert "".join(p["text"] for p in pieces) == "Reload with Voucher"
    assert [p["text"] for p in pieces if p["hit"]] == ["Re", "Voucher"]


def test_highlight_takes_regex_characters_literally():
    pieces = call("highlight", "a (b) c", ["(b)"])
    assert [p["text"] for p in pieces if p["hit"]] == ["(b)"]
