"""Test Cases page: every test case in one list, searched live in the browser
(static/js/testcase_search.js). The server sends the whole set once, with
each case's searchable text flattened into one string."""

import json

from fastapi import APIRouter, Depends, Request
from sqlalchemy.orm import Session, joinedload, selectinload

from app.database import get_db
from app.models import (
    Phase, Subtask, TestCase, TestCaseSection, TestCaseStatus, TestCaseStep, User,
)
from app.templating import templates

router = APIRouter()


def _search_text(tc: TestCase) -> str:
    parts = [tc.display_code, tc.title, tc.remark, tc.data_test, tc.msisdn, tc.channel]
    for step in tc.all_steps:
        parts += [step.step_text, step.expected_result]
        parts += [f"{item.title} {item.value}" for item in step.data_items]
    return "\n".join(p for p in parts if p)


def _row(tc: TestCase) -> dict:
    subtask = tc.subtask
    return {
        "id": tc.id,
        "code": tc.display_code,
        "title": tc.title,
        "status": tc.status.value,
        "statusLabel": tc.status.label,
        "story": subtask.phase.story.display_code,
        "storyTitle": subtask.phase.story.title,
        "subtask": subtask.display_code,
        "url": f"/subtasks/{subtask.id}",
        "assignee": tc.assignee.name if tc.assignee else "",
        "tester": tc.tester_user.name if tc.tester_user else "",
        "type": tc.test_type_ref.name if tc.test_type_ref else "",
        "text": _search_text(tc),
    }


def _json_for_script(data) -> str:
    """JSON safe inside <script>: nothing in it can close the tag."""
    return json.dumps(data, ensure_ascii=False).replace("<", "\\u003c").replace("&", "\\u0026")


@router.get("/testcases")
def testcase_search(request: Request, db: Session = Depends(get_db)):
    cases = (
        db.query(TestCase)
        .options(
            joinedload(TestCase.subtask).joinedload(Subtask.phase).joinedload(Phase.story),
            joinedload(TestCase.assignee), joinedload(TestCase.tester_user), joinedload(TestCase.test_type_ref),
            selectinload(TestCase.sections).selectinload(TestCaseSection.steps).selectinload(TestCaseStep.data_items),
        )
        .order_by(TestCase.id.desc())
        .all()
    )
    testers = db.query(User).filter(User.id.in_({c.tester_id for c in cases if c.tester_id})).order_by(User.name).all()
    return templates.TemplateResponse(request, "testcases/search.html", {
        "data_json": _json_for_script({"cases": [_row(c) for c in cases]}),
        "statuses": list(TestCaseStatus), "testers": testers, "total": len(cases),
    })
