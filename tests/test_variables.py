"""app/variables.py: sandboxed Python execution for {{variable}} Script
fields (run_script) and the Python Runner utility tool (run_snippet)."""
import json
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

import app.variables as variables
from app.variables import ScriptError, run_script, run_snippet


class _Api(BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps({"token": "abc123", "path": self.path}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


@pytest.fixture()
def api_url():
    server = HTTPServer(("127.0.0.1", 0), _Api)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_port}"
    server.shutdown()


def test_run_script_returns_the_return_value_as_a_string():
    assert run_script("return 1 + 2") == "3"


def test_run_script_supports_multiple_statements_before_the_return():
    assert run_script("x = 2\ny = 3\nreturn x * y") == "6"


def test_run_script_can_use_the_whitelisted_modules():
    result = run_script("return str(uuid.uuid4())")
    assert len(result) == 36  # a UUID4's string form


def test_run_script_raises_scripterror_on_exception():
    try:
        run_script("raise ValueError('boom')")
        assert False, "expected ScriptError"
    except ScriptError as exc:
        assert "boom" in str(exc)


def test_run_script_blocks_modules_that_are_not_allowed():
    with pytest.raises(ScriptError, match="'os' is not allowed"):
        run_script("import os\nreturn os.getcwd()")


def test_run_script_can_import_allowed_modules():
    assert run_script("import json\nfrom math import floor\nreturn json.dumps([floor(2.7)])") == "[2]"
    assert run_script("import urllib.parse\nreturn urllib.parse.quote('a b')") == "a%20b"


def test_run_script_can_call_an_api_with_requests(api_url):
    script = f"import requests\nreturn 'Bearer ' + requests.get('{api_url}/token', timeout=5).json()['token']"
    assert run_script(script) == "Bearer abc123"


def test_run_snippet_can_call_an_api_with_urllib(api_url):
    code = (
        "import json\nimport urllib.request\n"
        f"req = urllib.request.Request('{api_url}/t', headers={{'accept': 'application/json'}})\n"
        "with urllib.request.urlopen(req, timeout=5) as response:\n"
        "    print(json.loads(response.read().decode('utf-8'))['token'])\n"
    )
    assert run_snippet(code) == {"stdout": "abc123\n", "error": None}


def test_run_script_can_call_an_api_with_httpx(api_url):
    assert run_script(f"import httpx\nreturn httpx.get('{api_url}/x', timeout=5).json()['path']") == "/x"


def test_run_snippet_captures_printed_output():
    result = run_snippet('print("hello")\nprint(1 + 2)')
    assert result == {"stdout": "hello\n3\n", "error": None}


def test_run_snippet_keeps_output_printed_before_a_later_crash():
    result = run_snippet('print("before")\nraise ValueError("boom")')
    assert result["stdout"] == "before\n"
    assert result["error"] == "ValueError: boom"


def test_run_snippet_blocks_modules_that_are_not_allowed_same_as_run_script():
    for module in ("os", "subprocess", "socket", "sys", "shutil", "os.path", "importlib"):
        result = run_snippet(f"import {module}\nprint('ran')")
        assert result["stdout"] == "", module
        assert result["error"] == f"ImportError: Module '{module}' is not allowed in scripts", module


def test_run_snippet_cannot_import_around_the_guard():
    assert "not allowed" in run_snippet("__import__('os')")["error"]
    assert "not allowed" in run_snippet("from os import path")["error"]
    assert "not allowed" in run_snippet("from . import x")["error"]


def test_run_snippet_runs_the_token_script_from_the_api_client(api_url):
    code = (
        "import requests\n"
        f"URL = '{api_url}/api/v1/token'\n"
        "def get_token(url=URL):\n"
        "    response = requests.get(url, headers={'accept': 'application/json'}, timeout=5)\n"
        "    response.raise_for_status()\n"
        "    return f\"Bearer {response.json()['token']}\"\n"
        "print(get_token())\n"
    )
    assert run_snippet(code) == {"stdout": "Bearer abc123\n", "error": None}


def test_scripts_get_the_everyday_builtins_and_errors():
    assert run_snippet("print(isinstance(1, int), any([0, 1]), all([]), repr('x'))")["stdout"] == "True True True 'x'\n"
    result = run_snippet("try:\n    {}['k']\nexcept KeyError:\n    print('caught')")
    assert result == {"stdout": "caught\n", "error": None}


def test_the_timeout_allows_a_slow_api_call():
    assert variables.SCRIPT_TIMEOUT_SECONDS >= 10


def test_run_snippet_empty_script_is_a_no_op():
    assert run_snippet("") == {"stdout": "", "error": None}


def test_run_snippet_restores_sys_stdout_even_when_the_script_times_out(monkeypatch):
    monkeypatch.setattr(variables, "SCRIPT_TIMEOUT_SECONDS", 0.3)
    # Regression test for a real bug: redirect_stdout swaps the process-wide
    # sys.stdout, not something thread-local. A script whose background
    # thread never finishes (never reaches redirect_stdout's own __exit__)
    # would leave sys.stdout permanently hijacked into an orphaned buffer —
    # breaking print() (and this test's own assertions) for the rest of the
    # process, not just this one call, unless the swap is undone explicitly
    # regardless of whether the thread actually finished.
    original_stdout = sys.stdout
    result = run_snippet("while True:\n    pass")
    assert result["error"] == "Script timed out (soft limit: still running in the background)"
    assert sys.stdout is original_stdout

    # And a normal call afterward must still work — stdout wasn't left broken.
    assert run_snippet('print("still alive")') == {"stdout": "still alive\n", "error": None}
