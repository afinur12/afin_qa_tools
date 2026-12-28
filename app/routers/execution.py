from fastapi import APIRouter, Depends, Form, Request, Response
from fastapi.responses import JSONResponse, RedirectResponse
from sqlalchemy.orm import Session

from app import deletion
from app.database import get_db
from app.flash import redirect_with_flash
from app.templating import templates
from app.models import SECTION_LABELS, DEFAULT_SECTION_KINDS, LabelAttachType, Phase, PrebuiltTestCase, Story, Subtask, StepSection, TestCase, TestCaseSection, TestCaseStatus, TestCaseStep, TestCaseStepData, TestPriority, TestType
from app.labels import get_labels, set_labels
from app.step_copy import copy_steps, copy_steps_matching
from app.routers.stories import _parse_id, _user_dropdowns

router = APIRouter()


def _copy_destinations(db: Session) -> list[dict]:
    """Every test case, labelled "TASK › SUBTASK › CODE title", for the
    "Copy steps to…" dialog's destination list."""
    rows = (
        db.query(TestCase.id, TestCase.display_code, TestCase.title, Subtask.display_code, Story.display_code)
        .join(Subtask, TestCase.subtask_id == Subtask.id)
        .join(Phase, Subtask.phase_id == Phase.id)
        .join(Story, Phase.story_id == Story.id)
        .order_by(Story.id, Subtask.id, TestCase.id)
        .all()
    )
    return [
        {"id": tc_id, "group": f"{story_code} › {subtask_code}", "label": f"{code} {title}"}
        for tc_id, code, title, subtask_code, story_code in rows
    ]


def _render_execute(request: Request, testcase: TestCase, db: Session, error: str | None = None, status_code: int = 200):
    return templates.TemplateResponse(
        request,
        "testcases/execute.html",
        {
            "testcase": testcase,
            "statuses": list(TestCaseStatus),
            "section_kinds": list(StepSection),
            "section_labels": SECTION_LABELS,
            "test_types": db.query(TestType).order_by(TestType.name).all(),
            "test_priorities": db.query(TestPriority).order_by(TestPriority.name).all(),
            "prebuilts": db.query(PrebuiltTestCase).order_by(PrebuiltTestCase.name, PrebuiltTestCase.created_at.desc(), PrebuiltTestCase.id.desc()).all(),
            "current_label_ids": [l.id for l in get_labels(db, LabelAttachType.TESTCASE, testcase.id)],
            "testcase_labels": get_labels(db, LabelAttachType.TESTCASE, testcase.id),
            "copy_destinations": _copy_destinations(db),
            "error": error,
            **_user_dropdowns(db),
        },
        status_code=status_code,
    )


def _next_position(testcase: TestCase) -> int:
    return max((section.position for section in testcase.sections), default=-1) + 1


@router.get("/testcases/{testcase_id}/sections.json")
def testcase_sections_json(testcase_id: int, db: Session = Depends(get_db)):
    """The destination picker's section list — numbered the way the test
    case page numbers them (1 is the Description tab)."""
    testcase = db.get(TestCase, testcase_id)
    if testcase is None:
        return JSONResponse({"sections": []}, status_code=404)
    return JSONResponse({"sections": [
        {"id": section.id, "label": f"{index}. {section.label}", "step_count": len(section.steps)}
        for index, section in enumerate(testcase.sections, start=2)
    ]})


@router.post("/testcases/{testcase_id}/steps/copy-to")
def copy_steps_to(
    request: Request, testcase_id: int, section_id: int = Form(0), step_ids: list[int] = Form([]),
    mode: str = Form("section"), dest_testcase_id: int = Form(0), db: Session = Depends(get_db),
):
    """Append copies of this test case's ticked steps (Test Data and
    screenshots included) to a section of any test case — or, with
    mode=match, each into the destination's matching section."""
    source = db.get(TestCase, testcase_id)
    if source is None:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    back = f"/testcases/{testcase_id}/execute"
    if mode == "match":
        destination = db.get(TestCase, dest_testcase_id)
        if destination is None:
            return redirect_with_flash(back, "Pick a destination test case to copy the steps into.", category="danger")
        results = copy_steps_matching(db, source, set(step_ids), destination)
        copied = sum(len(new) for _, new, _ in results)
        if not copied:
            return redirect_with_flash(back, "No steps selected to copy.", category="danger")
        db.commit()
        added = sum(1 for _, _, was_added in results if was_added)
        message = f"Copied {copied} step{'' if copied == 1 else 's'} to {destination.display_code} into matching sections"
        if added:
            message += f", adding {added} new section{'' if added == 1 else 's'}"
        return redirect_with_flash(back, message + ".")
    target = db.get(TestCaseSection, section_id)
    if target is None:
        return redirect_with_flash(back, "Pick a destination section to copy the steps into.", category="danger")
    # Only steps that are actually on this page, in the page's own order.
    wanted = set(step_ids)
    steps = [step for section in source.sections for step in section.steps if step.id in wanted]
    if not steps:
        return redirect_with_flash(back, "No steps selected to copy.", category="danger")
    copy_steps(db, steps, target)
    db.commit()
    destination = db.get(TestCase, target.testcase_id)
    plural = "" if len(steps) == 1 else "s"
    return redirect_with_flash(back, f"Copied {len(steps)} step{plural} to {destination.display_code} › {target.label}.")


@router.post("/testcases/{testcase_id}/steps/screenshots/delete")
def delete_selected_step_screenshots(
    request: Request, testcase_id: int, step_ids: list[int] = Form([]), db: Session = Depends(get_db),
):
    """Delete every screenshot (rows and files) of this test case's ticked
    steps; the steps and their Test Data stay."""
    testcase = db.get(TestCase, testcase_id)
    if testcase is None:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    back = f"/testcases/{testcase_id}/execute"
    wanted = set(step_ids)
    steps = [step for section in testcase.sections for step in section.steps if step.id in wanted]
    removed = [deletion.delete_step_screenshots(db, step) for step in steps]
    total, touched = sum(removed), sum(1 for n in removed if n)
    if not total:
        return redirect_with_flash(back, "The selected steps have no screenshots.", category="danger")
    db.commit()
    return redirect_with_flash(
        back, f"Deleted {total} screenshot{'' if total == 1 else 's'} from {touched} step{'' if touched == 1 else 's'}."
    )


@router.get("/testcases/{testcase_id}/execute")
def execute_page(request: Request, testcase_id: int, db: Session = Depends(get_db)):
    testcase = db.get(TestCase, testcase_id)
    if testcase is None:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    return _render_execute(request, testcase, db)


@router.post("/testcases/{testcase_id}/section1")
def update_section1(
    request: Request,
    testcase_id: int,
    test_date: str = Form(""),
    test_priority_id: str = Form(""),
    test_type_id: str = Form(""),
    channel: str = Form(""),
    iteration: str = Form("1"),
    balance_before: str = Form("Rp. -"),
    balance_after: str = Form("Rp. -"),
    usage: str = Form("Rp. -"),
    remark: str | None = Form(None),
    data_test: str | None = Form(None),
    status: str = Form(...),
    assignee_id: str = Form(""),
    tester_id: str = Form(""),
    developer_id: str = Form(""),
    label_ids: list[int] = Form([]),
    msisdn: str | None = Form(None),
    planned_cost: str = Form(""),
    actual_cost: str = Form(""),
    db: Session = Depends(get_db),
):
    testcase = db.get(TestCase, testcase_id)
    if testcase is None:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)

    # Assign all submitted values to testcase object (in memory only, not yet committed)
    # This ensures validation error re-renders show submitted values, not stale DB values
    testcase.test_date = test_date
    testcase.test_priority_id = int(test_priority_id) if test_priority_id.strip().isdecimal() else None
    testcase.test_type_id = int(test_type_id) if test_type_id.strip().isdecimal() else None
    testcase.channel = channel
    # One "Iteration" field in the UI feeds both the docx header's free-text
    # iteration column and Jira Sync's numeric number_of_iteration — kept as
    # two DB columns since each downstream export expects its own shape.
    testcase.iteration = iteration or "1"
    testcase.number_of_iteration = int(iteration) if iteration.strip().isdecimal() else None
    testcase.balance_before = balance_before
    testcase.balance_after = balance_after
    testcase.usage = usage
    # Configuration & Data lives on the Testing Steps tab with its own form
    # (/config); only touch it when this form actually carries it.
    if remark is not None:
        testcase.remark = remark
    if data_test is not None:
        testcase.data_test = data_test
    testcase.assignee_id = _parse_id(assignee_id)
    testcase.tester_id = _parse_id(tester_id)
    testcase.developer_id = _parse_id(developer_id)
    set_labels(db, LabelAttachType.TESTCASE, testcase.id, label_ids)
    if msisdn is not None:
        testcase.msisdn = msisdn or None
    testcase.planned_cost = planned_cost or None
    testcase.actual_cost = actual_cost or None

    try:
        status_enum = TestCaseStatus(status)
    except ValueError:
        # Re-render with error, showing submitted values via testcase object
        return _render_execute(request, testcase, db, error="Invalid status.", status_code=422)

    testcase.status = status_enum
    db.commit()
    return RedirectResponse(url=f"/testcases/{testcase_id}/execute", status_code=303)


@router.post("/testcases/{testcase_id}/config")
def update_config(
    request: Request,
    testcase_id: int,
    msisdn: str = Form(""),
    data_test: str = Form(""),
    remark: str = Form(""),
    db: Session = Depends(get_db),
):
    """MSISDN configuration, Data Test and Remark (the card on the Testing
    Steps tab). Separate from section1 so each form saves only its own fields."""
    testcase = db.get(TestCase, testcase_id)
    if testcase is None:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    testcase.msisdn = msisdn or None
    testcase.data_test = data_test
    testcase.remark = remark
    db.commit()
    return RedirectResponse(url=f"/testcases/{testcase_id}/execute", status_code=303)


@router.post("/testcases/{testcase_id}/steps")
def create_step(
    request: Request,
    testcase_id: int,
    section: str = Form(...),
    step_text: str = Form(""),
    expected_result: str = Form(""),
    actual_result: str = Form(""),
    db: Session = Depends(get_db),
):
    testcase = db.get(TestCase, testcase_id)
    if testcase is None:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    try:
        section_enum = StepSection(section)
    except ValueError:
        # Invalid section (forged POST). Show clear error; submitted step data cannot be preserved
        # in the template since there's no "new step" form slot until the step is created.
        return _render_execute(request, testcase, db, error=f'Invalid section "{section}". Valid sections: PRECONDITION, MAIN, POSTCONDITION.', status_code=422)

    # Addressed by kind rather than section id: appends to the LAST section of
    # that kind, creating one if the test case has none. Keeps a plain
    # "add a MAIN step" request working now that a kind can appear repeatedly.
    matching = [s for s in testcase.sections if s.kind == section_enum]
    if matching:
        target = matching[-1]
    else:
        target = TestCaseSection(testcase_id=testcase_id, kind=section_enum, position=_next_position(testcase))
        db.add(target)
        db.flush()

    _add_step(db, target, step_text, expected_result, actual_result)
    db.commit()
    return RedirectResponse(url=f"/testcases/{testcase_id}/execute", status_code=303)


def _add_step(db: Session, section: TestCaseSection, step_text: str, expected: str, actual: str) -> None:
    next_no = max((step.step_no for step in section.steps), default=0) + 1
    db.add(
        TestCaseStep(
            section_id=section.id, step_no=next_no,
            step_text=step_text, expected_result=expected, actual_result=actual,
        )
    )


@router.post("/testcases/{testcase_id}/sections")
def create_section(
    request: Request,
    testcase_id: int,
    kind: str = Form(...),
    db: Session = Depends(get_db),
):
    testcase = db.get(TestCase, testcase_id)
    if testcase is None:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    try:
        kind_enum = StepSection(kind)
    except ValueError:
        return _render_execute(request, testcase, db, error=f'Invalid section "{kind}".', status_code=422)

    db.add(TestCaseSection(testcase_id=testcase_id, kind=kind_enum, position=_next_position(testcase)))
    db.commit()
    return RedirectResponse(url=f"/testcases/{testcase_id}/execute", status_code=303)


@router.post("/testcases/{testcase_id}/sections/reorder")
def reorder_sections(
    request: Request,
    testcase_id: int,
    order: str = Form(...),
    db: Session = Depends(get_db),
):
    """Persist a new section order.

    ``order`` is a comma-separated list of section ids in their new order.
    Ids that don't belong to this test case are rejected outright rather than
    partially applied.
    """
    testcase = db.get(TestCase, testcase_id)
    if testcase is None:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)

    by_id = {section.id: section for section in testcase.sections}
    try:
        requested = [int(value) for value in order.split(",") if value.strip()]
    except ValueError:
        return _render_execute(request, testcase, db, error="Invalid section order.", status_code=422)

    if sorted(requested) != sorted(by_id):
        return _render_execute(request, testcase, db, error="Section order does not match this test case.", status_code=422)

    for position, section_id in enumerate(requested):
        by_id[section_id].position = position
    db.commit()
    return RedirectResponse(url=f"/testcases/{testcase_id}/execute", status_code=303)


@router.post("/testcases/{testcase_id}/sections/{section_id}/delete")
def delete_section(request: Request, testcase_id: int, section_id: int, db: Session = Depends(get_db)):
    section = db.get(TestCaseSection, section_id)
    if section is None or section.testcase_id != testcase_id:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    deletion.delete_section(db, section)
    db.commit()
    return RedirectResponse(url=f"/testcases/{testcase_id}/execute", status_code=303)


@router.post("/testcases/{testcase_id}/sections/{section_id}/steps")
def create_step_in_section(
    request: Request,
    testcase_id: int,
    section_id: int,
    step_text: str = Form(""),
    expected_result: str = Form(""),
    actual_result: str = Form(""),
    db: Session = Depends(get_db),
):
    section = db.get(TestCaseSection, section_id)
    if section is None or section.testcase_id != testcase_id:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    _add_step(db, section, step_text, expected_result, actual_result)
    db.commit()
    return RedirectResponse(url=f"/testcases/{testcase_id}/execute", status_code=303)


@router.post("/testcases/{testcase_id}/sections/{section_id}/steps/reorder")
def reorder_steps(
    request: Request,
    testcase_id: int,
    section_id: int,
    order: str = Form(...),
    db: Session = Depends(get_db),
):
    """Persist a new step order within a section.

    ``order`` is a comma-separated list of step ids in their new order.
    Ids that don't belong to this section are rejected outright rather than
    partially applied.
    """
    testcase = db.get(TestCase, testcase_id)
    if testcase is None:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    section = db.get(TestCaseSection, section_id)
    if section is None or section.testcase_id != testcase_id:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)

    by_id = {step.id: step for step in section.steps}
    try:
        requested = [int(value) for value in order.split(",") if value.strip()]
    except ValueError:
        return _render_execute(request, testcase, db, error="Invalid step order.", status_code=422)

    if sorted(requested) != sorted(by_id):
        return _render_execute(request, testcase, db, error="Step order does not match this section.", status_code=422)

    for step_no, step_id in enumerate(requested, start=1):
        by_id[step_id].step_no = step_no
    db.commit()
    return RedirectResponse(url=f"/testcases/{testcase_id}/execute", status_code=303)


@router.post("/testcases/{testcase_id}/steps/{step_id}/edit")
def edit_step(
    request: Request,
    testcase_id: int,
    step_id: int,
    step_text: str = Form(""),
    expected_result: str = Form(""),
    actual_result: str = Form(""),
    db: Session = Depends(get_db),
):
    step = db.get(TestCaseStep, step_id)
    if step is None or step.testcase_id != testcase_id:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    step.step_text = step_text
    step.expected_result = expected_result
    step.actual_result = actual_result
    db.commit()
    return RedirectResponse(url=f"/testcases/{testcase_id}/execute", status_code=303)


@router.post("/testcases/{testcase_id}/steps/{step_id}/delete")
def delete_step(request: Request, testcase_id: int, step_id: int, db: Session = Depends(get_db)):
    step = db.get(TestCaseStep, step_id)
    if step is None or step.testcase_id != testcase_id:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    deletion.delete_step(db, step)
    db.commit()
    return RedirectResponse(url=f"/testcases/{testcase_id}/execute", status_code=303)


@router.post("/testcases/{testcase_id}/steps/{step_id}/data")
def create_step_data(request: Request, testcase_id: int, step_id: int, db: Session = Depends(get_db)):
    step = db.get(TestCaseStep, step_id)
    if step is None or step.testcase_id != testcase_id:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    next_order = max((item.order_no for item in step.data_items), default=0) + 1
    new_item = TestCaseStepData(step_id=step.id, order_no=next_order, title="", value="", language="TEXT")
    db.add(new_item)
    db.commit()
    # The page's own JS (testcases_step_data.js) inserts this straight into
    # the DOM instead of following the redirect below, so "+ Add Data"
    # doesn't collapse the step or lose scroll position the way a full page
    # reload would. A plain form submit (no-JS, or JS that failed to load)
    # still gets the redirect — same fallback pattern already used for the
    # paste-screenshot upload in app/routers/screenshots.py.
    if request.headers.get("X-Requested-With") == "fetch":
        db.refresh(step)
        return templates.TemplateResponse(
            request,
            "testcases/_step_data_item.html",
            {"testcase": db.get(TestCase, testcase_id), "step": step, "item": new_item, "index": len(step.data_items)},
        )
    return RedirectResponse(url=f"/testcases/{testcase_id}/execute", status_code=303)


@router.post("/testcases/{testcase_id}/steps/{step_id}/data/{data_id}/edit")
def edit_step_data(
    request: Request,
    testcase_id: int,
    step_id: int,
    data_id: int,
    title: str = Form(""),
    value: str = Form(""),
    language: str = Form("TEXT"),
    db: Session = Depends(get_db),
):
    data_item = db.get(TestCaseStepData, data_id)
    if data_item is None or data_item.step_id != step_id or data_item.step.testcase_id != testcase_id:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    data_item.title = title
    data_item.value = value
    data_item.language = language.strip() or "TEXT"
    db.commit()
    return RedirectResponse(url=f"/testcases/{testcase_id}/execute", status_code=303)


@router.post("/testcases/{testcase_id}/steps/{step_id}/data/{data_id}/delete")
def delete_step_data(request: Request, testcase_id: int, step_id: int, data_id: int, db: Session = Depends(get_db)):
    data_item = db.get(TestCaseStepData, data_id)
    if data_item is None or data_item.step_id != step_id or data_item.step.testcase_id != testcase_id:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    db.delete(data_item)
    db.commit()
    # Same AJAX/full-page-fallback split as create_step_data above — the
    # page's own JS removes the item's DOM node itself, no body needed.
    if request.headers.get("X-Requested-With") == "fetch":
        return Response(status_code=204)
    return RedirectResponse(url=f"/testcases/{testcase_id}/execute", status_code=303)


@router.post("/testcases/{testcase_id}/copy-from-prebuilt")
def copy_from_prebuilt(request: Request, testcase_id: int, prebuilt_id: str = Form(""), db: Session = Depends(get_db)):
    testcase = db.get(TestCase, testcase_id)
    if testcase is None:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)

    for section in list(testcase.sections):
        deletion.delete_section(db, section)
    db.flush()

    prebuilt = db.get(PrebuiltTestCase, int(prebuilt_id)) if prebuilt_id.strip().isdigit() else None
    if prebuilt is not None:
        # Steps/text only — this replaces the test case's steps, it doesn't
        # touch other fields (test type, remark, etc). Screenshots are never
        # part of a template, so the case ends up with none either way.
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
        db.commit()
        return redirect_with_flash(f"/testcases/{testcase_id}/execute", f"Steps copied from {prebuilt.name}.")

    for position, kind in enumerate(DEFAULT_SECTION_KINDS):
        db.add(TestCaseSection(testcase_id=testcase.id, kind=kind, position=position))
    db.commit()
    return redirect_with_flash(f"/testcases/{testcase_id}/execute", "Steps reset to blank.")
