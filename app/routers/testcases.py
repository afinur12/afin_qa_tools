import json
import re
import time
import uuid

from fastapi import APIRouter, Depends, File, Form, Request, UploadFile
from fastapi.responses import RedirectResponse
from sqlalchemy.orm import Session

from app import deletion
from app.database import get_db
from app.flash import redirect_with_flash
from app.jira_io import apply_jira_json_to_subtask
from app.structured_io import StructuredDataError, loads
from app.templating import templates
from app.models import (
    DEFAULT_SECTION_KINDS, PrebuiltTestCase, Subtask, TestCase, TestCaseSection, TestCaseStatus, TestCaseStep, User,
    generate_internal_key,
)
from app import testcase_io
from app.testcase_io import dict_to_testcase, extract_testcase_candidates

router = APIRouter()


@router.get("/subtasks/{subtask_id}/testcases/new")
def new_testcase_form(request: Request, subtask_id: int, db: Session = Depends(get_db)):
    subtask = db.get(Subtask, subtask_id)
    if subtask is None:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    return templates.TemplateResponse(
        request,
        "testcases/form.html",
        {
            "testcase": None, "subtask": subtask, "error": None,
            "values": {"display_code": "", "title": ""},
            "prebuilts": db.query(PrebuiltTestCase).order_by(PrebuiltTestCase.name, PrebuiltTestCase.created_at.desc(), PrebuiltTestCase.id.desc()).all(),
        },
    )


@router.post("/subtasks/{subtask_id}/testcases")
def create_testcase(
    request: Request,
    subtask_id: int,
    display_code: str = Form(...),
    title: str = Form(...),
    prebuilt_id: str = Form(""),
    db: Session = Depends(get_db),
):
    subtask = db.get(Subtask, subtask_id)
    if subtask is None:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    display_code = display_code.strip()
    title = title.strip()
    if db.query(TestCase).filter(TestCase.subtask_id == subtask_id, TestCase.display_code == display_code).first():
        return templates.TemplateResponse(
            request,
            "testcases/form.html",
            {
                "testcase": None,
                "subtask": subtask,
                "error": f'Code "{display_code}" is already used in this subtask.',
                "values": {"display_code": display_code, "title": title},
                "prebuilts": db.query(PrebuiltTestCase).order_by(PrebuiltTestCase.name, PrebuiltTestCase.created_at.desc(), PrebuiltTestCase.id.desc()).all(),
            },
            status_code=422,
        )
    testcase = TestCase(subtask_id=subtask_id, display_code=display_code, title=title, internal_key=generate_internal_key())
    db.add(testcase)
    db.flush()

    prebuilt = db.get(PrebuiltTestCase, int(prebuilt_id)) if prebuilt_id.strip().isdigit() else None
    if prebuilt is not None:
        # Copy the template's structure and step text. Screenshots are never
        # part of a template, so the new case starts with none.
        testcase.test_type_id = prebuilt.test_type_id
        testcase.remark = prebuilt.remark
        for source in prebuilt.sections:
            section = TestCaseSection(testcase_id=testcase.id, kind=source.kind, position=source.position)
            db.add(section)
            db.flush()
            for step in source.steps:
                db.add(
                    TestCaseStep(
                        section_id=section.id, step_no=step.step_no, step_text=step.step_text,
                        expected_result=step.expected_result, actual_result=step.actual_result,
                    )
                )
    else:
        # Blank case: one of each section, in the usual order, with no steps.
        for position, kind in enumerate(DEFAULT_SECTION_KINDS):
            db.add(TestCaseSection(testcase_id=testcase.id, kind=kind, position=position))
    db.commit()
    return redirect_with_flash(f"/subtasks/{subtask_id}", f"Test case {testcase.display_code} created.")


@router.post("/subtasks/{subtask_id}/testcases/import")
async def import_testcase(request: Request, subtask_id: int, file: UploadFile = File(...), db: Session = Depends(get_db)):
    subtask = db.get(Subtask, subtask_id)
    if subtask is None:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    try:
        data = loads(await file.read())
    except StructuredDataError as exc:
        return redirect_with_flash(f"/subtasks/{subtask_id}", str(exc), category="danger")
    try:
        testcase = dict_to_testcase(db, subtask_id, data)
    except ValueError as exc:
        db.rollback()
        return redirect_with_flash(f"/subtasks/{subtask_id}", str(exc), category="danger")
    db.commit()
    return redirect_with_flash(f"/subtasks/{subtask_id}", f"Test case {testcase.display_code} imported.")


# The preview step parks the parsed candidates on disk and gives the page a
# token, instead of round-tripping each candidate's JSON through a hidden
# form field: with base64 screenshots inside, one candidate easily passes
# Starlette's 1MB-per-field form limit ("Field exceeded maximum size of
# 1024KB"). Resolved under testcase_io.UPLOADS_DIR at call time so tests
# that redirect uploads redirect this too.
IMPORT_STASH_MAX_AGE_SECONDS = 24 * 60 * 60
_STASH_TOKEN = re.compile(r"[0-9a-f]{32}")


def _import_stash_dir():
    return testcase_io.UPLOADS_DIR / "import_tmp"


def _stash_candidates(candidates: list[dict]) -> str:
    stash = _import_stash_dir()
    stash.mkdir(parents=True, exist_ok=True)
    # Previews that were never confirmed (tab closed, Cancel) would otherwise
    # pile up — drop any older than a day.
    cutoff = time.time() - IMPORT_STASH_MAX_AGE_SECONDS
    for old in stash.glob("*.json"):
        try:
            if old.stat().st_mtime < cutoff:
                old.unlink()
        except OSError:
            pass
    token = uuid.uuid4().hex
    (stash / f"{token}.json").write_text(json.dumps(candidates), encoding="utf-8")
    return token


def _load_stashed_candidates(token: str) -> list[dict] | None:
    if not _STASH_TOKEN.fullmatch(token or ""):
        return None  # never let the token become a path outside the stash
    try:
        return json.loads((_import_stash_dir() / f"{token}.json").read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None


@router.post("/subtasks/{subtask_id}/testcases/import-preview")
async def import_testcases_preview(request: Request, subtask_id: int, file: UploadFile = File(...), db: Session = Depends(get_db)):
    subtask = db.get(Subtask, subtask_id)
    if subtask is None:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    try:
        data = loads(await file.read())
    except StructuredDataError as exc:
        return redirect_with_flash(f"/subtasks/{subtask_id}", str(exc), category="danger")
    # A Jira-shaped file (no "kind", a "test_cases" list) belongs to the Jira
    # Sync import, not this one — hand it over rather than rejecting it, so
    # either upload button takes it.
    if isinstance(data, dict) and "kind" not in data and isinstance(data.get("test_cases"), list):
        try:
            apply_jira_json_to_subtask(db, subtask, data)
        except ValueError as exc:
            db.rollback()
            return redirect_with_flash(f"/subtasks/{subtask_id}", str(exc), category="danger")
        db.commit()
        return redirect_with_flash(f"/subtasks/{subtask_id}", f"Jira data imported into {subtask.display_code}.")
    try:
        candidates = extract_testcase_candidates(data)
    except ValueError as exc:
        return redirect_with_flash(f"/subtasks/{subtask_id}", str(exc), category="danger")
    if not candidates:
        return redirect_with_flash(f"/subtasks/{subtask_id}", "That file has no test cases to import.", category="danger")
    # Post / redirect / get: the preview gets its own address, so a page that
    # uploaded the file in the background (showing its progress) just opens
    # it, and a refresh shows the preview again instead of re-posting.
    token = _stash_candidates(candidates)
    return RedirectResponse(f"/subtasks/{subtask_id}/testcases/import-preview/{token}", status_code=303)


@router.get("/subtasks/{subtask_id}/testcases/import-preview/{token}")
def show_import_preview(request: Request, subtask_id: int, token: str, db: Session = Depends(get_db)):
    subtask = db.get(Subtask, subtask_id)
    if subtask is None:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    candidates = _load_stashed_candidates(token)
    if candidates is None:
        return redirect_with_flash(
            f"/subtasks/{subtask_id}", "That import preview has expired. Upload the file again.", category="danger"
        )
    return templates.TemplateResponse(
        request, "testcases/import_preview.html", {"subtask": subtask, "rows": candidates, "token": token},
    )


@router.post("/subtasks/{subtask_id}/testcases/import-confirm")
def import_testcases_confirm(
    request: Request,
    subtask_id: int,
    token: str = Form(""),
    selected: list[int] = Form([]),
    db: Session = Depends(get_db),
):
    subtask = db.get(Subtask, subtask_id)
    if subtask is None:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    if not selected:
        return redirect_with_flash(f"/subtasks/{subtask_id}", "No test cases selected to import.", category="danger")
    candidates = _load_stashed_candidates(token)
    if candidates is None:
        return redirect_with_flash(
            f"/subtasks/{subtask_id}", "This import preview has expired — upload the file again.", category="danger",
        )
    try:
        fields_list = [candidates[i] for i in selected]
    except IndexError:
        return redirect_with_flash(f"/subtasks/{subtask_id}", "That selection doesn't match the uploaded file.", category="danger")
    created = []
    try:
        for fields in fields_list:
            created.append(dict_to_testcase(db, subtask_id, {"kind": "testcase", "testcase": fields}))
    except ValueError as exc:
        db.rollback()
        return redirect_with_flash(f"/subtasks/{subtask_id}", str(exc), category="danger")
    db.commit()
    (_import_stash_dir() / f"{token}.json").unlink(missing_ok=True)
    plural = "" if len(created) == 1 else "s"
    return redirect_with_flash(f"/subtasks/{subtask_id}", f"{len(created)} test case{plural} imported.")


@router.get("/testcases/{testcase_id}/edit")
def edit_testcase_form(request: Request, testcase_id: int, db: Session = Depends(get_db)):
    testcase = db.get(TestCase, testcase_id)
    if testcase is None:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    return templates.TemplateResponse(
        request,
        "testcases/form.html",
        {
            "testcase": testcase,
            "subtask": testcase.subtask,
            "error": None,
            "values": {"display_code": testcase.display_code, "title": testcase.title},
        },
    )


@router.post("/testcases/{testcase_id}/edit")
def update_testcase(
    request: Request,
    testcase_id: int,
    display_code: str = Form(...),
    title: str = Form(...),
    db: Session = Depends(get_db),
):
    testcase = db.get(TestCase, testcase_id)
    if testcase is None:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    display_code = display_code.strip()
    title = title.strip()
    conflict = (
        db.query(TestCase)
        .filter(TestCase.subtask_id == testcase.subtask_id, TestCase.display_code == display_code, TestCase.id != testcase_id)
        .first()
    )
    if conflict:
        return templates.TemplateResponse(
            request,
            "testcases/form.html",
            {
                "testcase": testcase,
                "subtask": testcase.subtask,
                "error": f'Code "{display_code}" is already used in this subtask.',
                "values": {"display_code": display_code, "title": title},
            },
            status_code=422,
        )
    testcase.display_code = display_code
    testcase.title = title
    db.commit()
    return redirect_with_flash(f"/testcases/{testcase.id}/execute", f"Test case {testcase.display_code} updated.")


@router.post("/testcases/{testcase_id}/delete")
def delete_testcase(request: Request, testcase_id: int, db: Session = Depends(get_db)):
    testcase = db.get(TestCase, testcase_id)
    if testcase is None:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    subtask_id = testcase.subtask_id
    code = testcase.display_code
    # Cascades to its steps, their screenshots, and those files on disk, so
    # the case can be removed without clearing its steps out first.
    deletion.delete_testcase(db, testcase)
    db.commit()
    return redirect_with_flash(f"/subtasks/{subtask_id}", f"Test case {code} deleted.", category="danger")


@router.post("/subtasks/{subtask_id}/testcases/delete-selected")
def delete_selected_testcases(
    request: Request, subtask_id: int, testcase_ids: list[int] = Form([]), db: Session = Depends(get_db),
):
    subtask = db.get(Subtask, subtask_id)
    if subtask is None:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    # Only this subtask's own cases — an id from elsewhere is ignored, never deleted.
    wanted = set(testcase_ids)
    doomed = [tc for tc in subtask.testcases if tc.id in wanted]
    if not doomed:
        return redirect_with_flash(f"/subtasks/{subtask_id}", "No test cases selected to delete.", category="danger")
    for testcase in doomed:
        deletion.delete_testcase(db, testcase)
    db.commit()
    message = f"Deleted {len(doomed)} test case{'' if len(doomed) == 1 else 's'}."
    return redirect_with_flash(f"/subtasks/{subtask_id}", message, category="danger")


# "Edit selected" on the subtask page: an iteration is a whole number (the
# test case page accepts any text, but a bulk value lands on every case), and
# costs are kept as typed, within their column's width.
BULK_ITERATION = re.compile(r"[1-9]\d{0,3}")
MAX_COST_CHARS = 64


@router.post("/subtasks/{subtask_id}/testcases/bulk-edit")
def bulk_edit_selected_testcases(
    request: Request, subtask_id: int, testcase_ids: list[int] = Form([]),
    status: str = Form(""), assignee_id: str = Form(""), tester_id: str = Form(""), iteration: str = Form(""),
    planned_cost: str = Form(""), actual_cost: str = Form(""),
    db: Session = Depends(get_db),
):
    """Set the same values on every selected test case of this subtask. Each
    field is optional: left empty it keeps every test case's own value. An
    assignee or tester of "none" clears it. Nothing changes unless every
    value given is valid."""
    subtask = db.get(Subtask, subtask_id)
    if subtask is None:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    back = f"/subtasks/{subtask_id}"

    def refuse(message: str):
        return redirect_with_flash(back, message, category="danger")

    changes: dict = {}
    described: list[str] = []
    if status.strip():
        try:
            new_status = TestCaseStatus(status.strip())
        except ValueError:
            return refuse("Pick a valid status.")
        changes["status"] = new_status
        described.append(f"status {new_status.label}")
    for field, role, raw in (("assignee_id", "assignee", assignee_id), ("tester_id", "tester", tester_id)):
        person = raw.strip()
        if person == "none":
            changes[field] = None
            described.append(f"{role} nobody")
        elif person:
            user = db.get(User, int(person)) if person.isdecimal() else None
            if user is None:
                return refuse(f"That {role} no longer exists.")
            changes[field] = user.id
            described.append(f"{role} {user.name}")
    iteration = iteration.strip()
    if iteration:
        if not BULK_ITERATION.fullmatch(iteration):
            return refuse("Iteration must be a whole number, 1 or more.")
        # Same pair the test case page keeps in step (see update_section1).
        changes["iteration"] = iteration
        changes["number_of_iteration"] = int(iteration)
        described.append(f"iteration {iteration}")
    for field, label, value in (("planned_cost", "planned cost", planned_cost.strip()),
                                ("actual_cost", "actual cost", actual_cost.strip())):
        if value:
            if len(value) > MAX_COST_CHARS:
                return refuse(f"Costs can be at most {MAX_COST_CHARS} characters.")
            changes[field] = value
            described.append(f"{label} {value}")
    if not changes:
        return refuse("Pick at least one thing to change.")

    # Only this subtask's own cases — an id from elsewhere is ignored.
    wanted = set(testcase_ids)
    chosen = [tc for tc in subtask.testcases if tc.id in wanted]
    if not chosen:
        return refuse("No test cases selected.")
    for testcase in chosen:
        for attribute, value in changes.items():
            setattr(testcase, attribute, value)
    db.commit()
    return redirect_with_flash(
        back, f"Updated {len(chosen)} test case{'' if len(chosen) == 1 else 's'}: {', '.join(described)}."
    )
