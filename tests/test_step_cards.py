import re
from pathlib import Path

from tests.test_execution import _create_testcase

JS = Path(__file__).resolve().parent.parent / "app" / "static" / "js"


def _page(client, code="SV-1", expected="Menu opens"):
    tid = _create_testcase(client, code)
    client.post(f"/testcases/{tid}/steps",
                data={"section": "MAIN", "step_text": "Open menu", "expected_result": expected, "actual_result": ""})
    client.post(f"/testcases/{tid}/steps",
                data={"section": "MAIN", "step_text": "Blank one", "expected_result": "", "actual_result": ""})
    return client.get(f"/testcases/{tid}/execute").text


def test_layout_switch_and_script_are_on_the_page(client):
    html = _page(client)
    assert 'data-step-view="list"' in html and 'data-step-view="cards"' in html
    assert "js/step_view.js" in html


def test_every_step_carries_a_glance_block(client):
    html = _page(client)
    assert html.count("data-step-glance") == 2
    assert re.search(r'data-glance-exp>Menu opens<', html)
    assert 'is-empty" data-glance-exp>No expected result yet' in html
    assert "No screenshot yet" in html


def test_view_choice_is_remembered_in_local_storage():
    src = (JS / "step_view.js").read_text(encoding="utf-8")
    assert 'localStorage.getItem(KEY) === "cards"' in src and "setItem(KEY" in src
