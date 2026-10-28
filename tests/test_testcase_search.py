"""Test Cases page: every test case, searched live in the browser."""

import json
import re

import pytest

from app.models import (
    Phase, PhaseType, Story, StepSection, Subtask, SubtaskType, TestCase, TestCaseSection, TestCaseStatus,
    TestCaseStep, User, UserType, generate_internal_key,
)


@pytest.fixture()
def cases(db_session):
    story = Story(display_code="AS-1", title="Reload story", internal_key=generate_internal_key())
    db_session.add(story)
    db_session.flush()
    phase = Phase(story_id=story.id, type=PhaseType.SIT)
    db_session.add(phase)
    db_session.flush()
    subtask = Subtask(phase_id=phase.id, display_code="BM-1", title="Reload execution",
                      internal_key=generate_internal_key(), subtask_type=SubtaskType.EXECUTION)
    db_session.add(subtask)
    tester = User(name="Dewi Tester", type=UserType.TESTER)
    db_session.add(tester)
    db_session.flush()
    first = TestCase(subtask_id=subtask.id, display_code="TC-1", title="Reload with voucher",
                     internal_key=generate_internal_key(), status=TestCaseStatus.PASS, tester_id=tester.id,
                     remark="checked twice", msisdn="6281944223954")
    second = TestCase(subtask_id=subtask.id, display_code="TC-2", title="Check balance",
                      internal_key=generate_internal_key(), status=TestCaseStatus.FAIL)
    db_session.add_all([first, second])
    db_session.flush()
    section = TestCaseSection(testcase_id=second.id, kind=StepSection.MAIN, position=0)
    db_session.add(section)
    db_session.flush()
    db_session.add(TestCaseStep(section_id=section.id, step_no=1, step_text="Open the zebra menu",
                                expected_result="Menu shows quota"))
    db_session.commit()
    return subtask, first, second


def _data(html):
    raw = re.search(r'<script type="application/json" id="tc-data">(.*?)</script>', html, re.S).group(1)
    return json.loads(raw)


def test_page_lists_every_test_case_with_where_it_lives(client, cases):
    subtask, first, second = cases
    html = client.get("/testcases").text
    rows = {row["code"]: row for row in _data(html)["cases"]}
    assert set(rows) == {"TC-1", "TC-2"}
    one = rows["TC-1"]
    assert one["title"] == "Reload with voucher" and one["status"] == "PASS"
    assert one["story"] == "AS-1" and one["subtask"] == "BM-1" and one["url"] == f"/subtasks/{subtask.id}"
    assert one["tester"] == "Dewi Tester"
    assert "6281944223954" in one["text"] and "checked twice" in one["text"]


def test_search_text_includes_step_wording(client, cases):
    rows = {row["code"]: row for row in _data(client.get("/testcases").text)["cases"]}
    assert "zebra" in rows["TC-2"]["text"].lower() and "menu shows quota" in rows["TC-2"]["text"].lower()
    assert "zebra" not in rows["TC-1"]["text"].lower()


def test_page_has_search_box_filters_and_sidebar_entry(client, cases):
    html = client.get("/testcases").text
    assert 'id="tc-search"' in html and 'id="tc-status"' in html and 'id="tc-tester"' in html
    assert "js/testcase_search.js" in html
    assert '<option value="PASS">PASS</option>' in html and "Dewi Tester" in html
    assert 'class="nav-link active" href="/testcases"' in html
    assert 'class="nav-link " href="/stories"' in html


def test_json_cannot_break_out_of_its_script_tag(client, cases, db_session):
    subtask, first, _ = cases
    first.title = "</script><b>x</b>"
    db_session.commit()
    html = client.get("/testcases").text
    assert "</script><b>" not in html
    assert any(row["title"] == "</script><b>x</b>" for row in _data(html)["cases"])
