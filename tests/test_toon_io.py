"""TOON next to JSON: every export can be downloaded as .toon (fewer tokens
for an LLM) and every import takes either format."""

import json
from urllib.parse import unquote

import pytest

import app.routers.testcases as testcases_router
from app.models import (
    ApiCollection, ApiRequest, Phase, PhaseType, Story, StepSection, Subtask, SubtaskType, TestCase,
    TestCaseSection, TestCaseStep, generate_internal_key,
)
from app.structured_io import StructuredDataError, dumps, loads, normalize_format, swap_extension
from toon_format import decode


@pytest.fixture(autouse=True)
def import_stash(monkeypatch, tmp_path):
    monkeypatch.setattr(testcases_router, "_import_stash_dir", lambda: tmp_path / "import_tmp")


@pytest.fixture()
def world(db_session):
    story = Story(display_code="AS-1", title="Reload story", internal_key=generate_internal_key())
    db_session.add(story)
    db_session.flush()
    phase = Phase(story_id=story.id, type=PhaseType.SIT)
    db_session.add(phase)
    db_session.flush()
    subtask = Subtask(phase_id=phase.id, display_code="BM-1", title="Reload execution",
                      internal_key=generate_internal_key(), subtask_type=SubtaskType.EXECUTION)
    db_session.add(subtask)
    db_session.flush()
    case = TestCase(subtask_id=subtask.id, display_code="TC-1", title="Reload, with voucher: \"quoted\"",
                    internal_key=generate_internal_key(), remark="line one\nline two")
    db_session.add(case)
    db_session.flush()
    section = TestCaseSection(testcase_id=case.id, kind=StepSection.MAIN, position=0)
    db_session.add(section)
    db_session.flush()
    db_session.add(TestCaseStep(section_id=section.id, step_no=1, step_text="Open the menu\nthen tap Reload",
                                expected_result="Quota shows: 5 GB"))
    db_session.commit()
    return story, phase, subtask, case


def _toon_file(text, name="export.toon"):
    return {"file": (name, text, "text/plain")}


# ── the helper ──────────────────────────────────────────────────────────────

DATA = {"kind": "x", "n": 3, "items": [{"a": 1, "b": "p, q"}, {"a": 2, "b": "multi\nline"}], "none": None, "t": True}


def test_toon_round_trips_through_the_helper():
    assert loads(dumps(DATA, "toon")) == DATA
    assert loads(dumps(DATA, "json").encode()) == DATA
    assert loads(dumps(DATA, "toon").encode("utf-8")) == DATA


def test_loads_reads_either_format_whatever_the_file_is_called_and_ignores_a_bom():
    assert loads(b"\xef\xbb\xbf" + dumps(DATA, "toon").encode()) == DATA
    assert loads(b"\xef\xbb\xbf" + dumps(DATA, "json").encode()) == DATA


def test_loads_rejects_what_is_neither():
    for junk in (b"", b"   ", b"\x00\x01\x02", b"{ not json", b"[1, 2", b"hello world"):
        with pytest.raises(StructuredDataError):
            loads(junk)


def test_format_and_filename_helpers():
    assert normalize_format("TOON") == "toon" and normalize_format("json") == "json"
    assert normalize_format(None) == "json" and normalize_format("yaml") == "json"
    assert swap_extension("BM-1.json", "toon") == "BM-1.toon"
    assert swap_extension("Col.postman_collection.json", "toon") == "Col.postman_collection.toon"
    assert swap_extension("BM-1 - jira export.json", "json") == "BM-1 - jira export.json"


# ── exports ─────────────────────────────────────────────────────────────────

def _same_as_json(client, url, **kwargs):
    as_json = client.request(kwargs.get("method", "GET"), url, **{k: v for k, v in kwargs.items() if k != "method"})
    toon = client.request(kwargs.get("method", "GET"), url + ("&" if "?" in url else "?") + "format=toon",
                          **{k: v for k, v in kwargs.items() if k != "method"})
    assert as_json.status_code == toon.status_code == 200
    assert as_json.headers["content-type"].startswith("application/json")
    assert toon.headers["content-type"].startswith("text/plain")
    assert ".toon" in unquote(toon.headers["content-disposition"])
    assert ".json" not in unquote(toon.headers["content-disposition"])
    from_toon, from_json = decode(toon.content.decode("utf-8")), json.loads(as_json.content)
    for doc in (from_toon, from_json):  # a Postman export gets a fresh id every time
        (doc.get("info") or {}).pop("_postman_id", None)
    assert from_toon == from_json
    return toon


def test_every_export_has_a_toon_twin(client, world):
    story, phase, subtask, case = world
    _same_as_json(client, f"/testcases/{case.id}/export-json")
    _same_as_json(client, f"/subtasks/{subtask.id}/export-json")
    _same_as_json(client, f"/stories/{story.id}/export-json")
    _same_as_json(client, f"/subtasks/{subtask.id}/export-jira-json")
    _same_as_json(client, "/settings/export")


def test_selected_test_cases_export_as_toon(client, world):
    _, _, subtask, case = world
    url = f"/subtasks/{subtask.id}/testcases/export-selected"
    as_json = client.post(url, data={"testcase_ids": [case.id]})
    toon = client.post(url, data={"testcase_ids": [case.id], "format": "toon"})
    assert toon.headers["content-type"].startswith("text/plain")
    assert "selected.toon" in unquote(toon.headers["content-disposition"])
    assert decode(toon.content.decode("utf-8")) == json.loads(as_json.content)


def test_api_collection_exports_as_toon(client, db_session):
    collection = ApiCollection(name="Rewards")
    db_session.add(collection)
    db_session.flush()
    db_session.add(ApiRequest(collection_id=collection.id, name="List", method="GET", url="https://x.test/a"))
    db_session.commit()
    toon = _same_as_json(client, f"/api-client/collections/{collection.id}/export")
    assert "Rewards.postman_collection.toon" in unquote(toon.headers["content-disposition"])


def test_an_unknown_format_falls_back_to_json(client, world):
    _, _, _, case = world
    response = client.get(f"/testcases/{case.id}/export-json?format=yaml")
    assert response.headers["content-type"].startswith("application/json")


# ── imports ─────────────────────────────────────────────────────────────────

def _toon_of(client, url):
    return client.get(url + ("&" if "?" in url else "?") + "format=toon").content.decode("utf-8")


def test_a_test_case_toon_file_imports(client, world, db_session):
    _, _, subtask, case = world
    text = _toon_of(client, f"/testcases/{case.id}/export-json")
    response = client.post(f"/subtasks/{subtask.id}/testcases/import", files=_toon_file(text), follow_redirects=False)
    assert response.status_code == 303
    db_session.expire_all()
    copies = db_session.query(TestCase).filter(TestCase.subtask_id == subtask.id).all()
    assert len(copies) == 2
    new = max(copies, key=lambda tc: tc.id)
    assert new.title == case.title and new.remark == "line one\nline two"
    assert new.all_steps[0].step_text == "Open the menu\nthen tap Reload"
    assert new.all_steps[0].expected_result == "Quota shows: 5 GB"


def test_import_preview_takes_a_toon_file(client, world):
    _, _, subtask, case = world
    text = _toon_of(client, f"/subtasks/{subtask.id}/export-json")
    response = client.post(f"/subtasks/{subtask.id}/testcases/import-preview", files=_toon_file(text),
                           follow_redirects=False)
    assert response.status_code == 303 and "import-preview/" in response.headers["location"]


def test_a_story_and_a_subtask_toon_file_import(client, world, db_session):
    story, phase, subtask, _ = world
    text = _toon_of(client, f"/stories/{story.id}/export-json")
    response = client.post("/stories/import", files=_toon_file(text), follow_redirects=False)
    assert response.status_code == 303
    db_session.expire_all()
    assert db_session.query(Story).count() == 2

    sub_text = _toon_of(client, f"/subtasks/{subtask.id}/export-json")
    response = client.post(f"/phases/{phase.id}/subtasks/import", files=_toon_file(sub_text), follow_redirects=False)
    assert response.status_code == 303
    db_session.expire_all()
    assert db_session.query(Subtask).filter(Subtask.phase_id == phase.id).count() == 2


def test_a_jira_toon_file_imports(client, world, db_session):
    _, _, subtask, _ = world
    text = _toon_of(client, f"/subtasks/{subtask.id}/export-jira-json")
    response = client.post(f"/subtasks/{subtask.id}/import-jira-json", files=_toon_file(text), follow_redirects=False)
    assert response.status_code == 303
    assert "isn" not in unquote(response.cookies.get("flash", ""))  # not "isn't valid"


def test_settings_toon_file_imports(client, world):
    text = _toon_of(client, "/settings/export")
    response = client.post("/settings/import", files=_toon_file(text), follow_redirects=False)
    assert response.status_code == 303
    assert response.cookies.get("flash_type") != "danger"


def test_an_api_collection_toon_file_imports(client, db_session):
    collection = ApiCollection(name="Rewards")
    db_session.add(collection)
    db_session.flush()
    db_session.add(ApiRequest(collection_id=collection.id, name="List", method="GET", url="https://x.test/a"))
    db_session.commit()
    text = _toon_of(client, f"/api-client/collections/{collection.id}/export")
    response = client.post("/api-client/collections/import", files=_toon_file(text), follow_redirects=False)
    assert response.status_code == 303
    db_session.expire_all()
    assert db_session.query(ApiCollection).count() == 2


def test_json_files_still_import(client, world, db_session):
    _, _, subtask, case = world
    text = client.get(f"/testcases/{case.id}/export-json").text
    response = client.post(f"/subtasks/{subtask.id}/testcases/import",
                           files={"file": ("x.json", text, "application/json")}, follow_redirects=False)
    assert response.status_code == 303
    db_session.expire_all()
    assert db_session.query(TestCase).filter(TestCase.subtask_id == subtask.id).count() == 2


def test_a_file_that_is_neither_format_is_refused_kindly(client, world):
    _, phase, subtask, _ = world
    garbage = _toon_file("{ definitely: [not valid")
    for url in (f"/subtasks/{subtask.id}/testcases/import", f"/subtasks/{subtask.id}/testcases/import-preview",
                f"/subtasks/{subtask.id}/import-jira-json", "/stories/import", "/settings/import",
                "/api-client/collections/import", f"/phases/{phase.id}/subtasks/import"):
        response = client.post(url, files=garbage, follow_redirects=False)
        assert response.status_code == 303, url
        assert response.cookies.get("flash_type") == "danger", url
        assert "valid JSON or TOON" in unquote(response.cookies.get("flash", "")), url


# ── the buttons ─────────────────────────────────────────────────────────────

def test_each_export_has_its_own_toon_button_and_imports_accept_toon(client, world):
    story, _, subtask, case = world
    for url in (f"/stories/{story.id}", f"/subtasks/{subtask.id}", f"/testcases/{case.id}/execute"):
        html = client.get(url).text
        assert 'name="format" value="toon"' in html, url
    sub = client.get(f"/subtasks/{subtask.id}").text
    assert 'data-submit-selected="export-selected-form" data-selection-name="testcase_ids" data-format="toon"' in sub
    assert "format=toon" in sub  # the Jira download
    assert 'accept=".json,.toon,application/json,text/plain"' in sub
    assert 'accept="application/json"' not in sub
    settings = client.get("/settings/labels").text
    assert "/settings/export?format=toon" in settings and 'accept=".json,.toon,application/json,text/plain"' in settings
