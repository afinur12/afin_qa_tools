import re

from app.models import TestCase
from tests.test_execution import _create_testcase

SECTION1 = {"status": "TO_DO", "iteration": "1"}


def _tc(db_session, testcase_id):
    db_session.expire_all()
    return db_session.get(TestCase, int(testcase_id))


def test_config_route_saves_its_three_fields(client, db_session):
    tid = _create_testcase(client, "CF-1")
    r = client.post(f"/testcases/{tid}/config",
                    data={"msisdn": "A: 62812", "data_test": "x\ny", "remark": "note"}, follow_redirects=False)
    assert r.status_code == 303
    tc = _tc(db_session, tid)
    assert (tc.msisdn, tc.data_test, tc.remark) == ("A: 62812", "x\ny", "note")


def test_saving_description_leaves_config_fields_alone(client, db_session):
    tid = _create_testcase(client, "CF-2")
    client.post(f"/testcases/{tid}/config", data={"msisdn": "keep", "data_test": "keep2", "remark": "keep3"})
    r = client.post(f"/testcases/{tid}/section1", data={**SECTION1, "channel": "web"}, follow_redirects=False)
    assert r.status_code == 303
    tc = _tc(db_session, tid)
    assert (tc.msisdn, tc.data_test, tc.remark, tc.channel) == ("keep", "keep2", "keep3", "web")


def test_card_is_on_testing_tab_not_description(client):
    tid = _create_testcase(client, "CF-3")
    html = client.get(f"/testcases/{tid}/execute").text
    desc, testing = html.split('data-tab-panel="testing"', 1)
    assert 'name="msisdn"' not in desc and 'name="data_test"' not in desc
    assert re.search(r'action="/testcases/\d+/config"', testing.split('data-tab-panel="preview"')[0])
    assert testing.index('name="msisdn"') < testing.index("data-pillnav")
