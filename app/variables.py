"""Resolve ``{{name}}`` placeholders in a request's URL/headers/body.

Precedence at send time: COLLECTION > GLOBAL > BUILTIN — a variable saved
on the current collection shadows a same-named global one, which in turn
shadows a same-named built-in. A VALUE variable is a plain string; a
SCRIPT variable is a short Python snippet re-run fresh on every call (so
e.g. {{uuid}} is a new UUID each time), executed in a restricted namespace
under a soft timeout via a background thread — the request handler never
blocks forever on a runaway script, though (Windows has no SIGALRM, so
there's no way to hard-kill a Python thread) an abandoned script keeps
running until it finishes on its own.

Scripts may `import` only the modules in ALLOWED_MODULES: `requests`,
`httpx` and `urllib.request` so a script can call an API (e.g. fetch a token), plus harmless
standard-library helpers. Anything that reaches the file system or runs
commands (os, subprocess, socket, sys, ...) is refused. This is a guard
against mistakes, not a hardened sandbox: only run scripts you trust.
"""

import base64
import hashlib
import io
import random
import re
import sys
import threading
import time
import uuid
from contextlib import redirect_stdout
from datetime import datetime, timezone

from sqlalchemy.orm import Session

from app.models import ApiVariable, ApiVariableKind, ApiVariableScope

VAR_PATTERN = re.compile(r"\{\{\s*([a-zA-Z_][a-zA-Z0-9_-]*)\s*\}\}")

# Long enough for an API call (a token fetch) to finish; a hung call is still cut off.
SCRIPT_TIMEOUT_SECONDS = 15.0

_SAFE_BUILTIN_NAMES = (
    "str", "int", "float", "bool", "len", "range", "list", "dict", "tuple", "set",
    "abs", "min", "max", "sum", "round", "sorted", "enumerate", "zip", "map", "filter",
    "isinstance", "any", "all", "reversed", "repr", "bytes",
    "True", "False", "None", "print",
    "Exception", "ValueError", "TypeError", "KeyError", "IndexError", "AttributeError",
    "RuntimeError", "ImportError",
)

# A module is importable if it is listed here or is a submodule of a listed one.
ALLOWED_MODULES = (
    "requests", "httpx",
    "json", "re", "math", "datetime", "time", "uuid", "random", "base64", "hashlib", "hmac", "secrets",
    "string", "urllib.parse", "urllib.request", "urllib.error", "collections", "itertools", "statistics", "decimal", "csv", "textwrap",
)


def _guarded_import(name, globals=None, locals=None, fromlist=(), level=0):
    import builtins

    allowed = level == 0 and any(name == m or name.startswith(m + ".") for m in ALLOWED_MODULES)
    if not allowed:
        raise ImportError(f"Module '{name}' is not allowed in scripts")
    return builtins.__import__(name, globals, locals, fromlist, level)


def _safe_namespace() -> dict:
    import builtins

    safe_builtins = {name: getattr(builtins, name) for name in _SAFE_BUILTIN_NAMES if hasattr(builtins, name)}
    safe_builtins["__import__"] = _guarded_import
    return {
        "__builtins__": safe_builtins,
        "uuid": uuid,
        "time": time,
        "timezone": timezone,
        "datetime": datetime,
        "random": random,
        "hashlib": hashlib,
        "base64": base64,
    }


class ScriptError(Exception):
    pass


def run_script(script: str) -> str:
    """Run a variable's script (the body of an implicit function — the
    author writes `return <expr>` same as inside any Python function) and
    return its result as a string."""
    indented = "\n".join("    " + line for line in (script or "").splitlines()) or "    pass"
    source = f"def __variable_script__():\n{indented}\n"

    result_box: dict = {}

    def _run():
        try:
            local_ns: dict = {}
            exec(compile(source, "<variable-script>", "exec"), _safe_namespace(), local_ns)
            result_box["value"] = local_ns["__variable_script__"]()
        except Exception as exc:  # noqa: BLE001 - surfaced to the caller, never a 500
            result_box["error"] = f"{type(exc).__name__}: {exc}"

    thread = threading.Thread(target=_run, daemon=True)
    thread.start()
    thread.join(SCRIPT_TIMEOUT_SECONDS)
    if thread.is_alive():
        raise ScriptError("Script timed out")
    if "error" in result_box:
        raise ScriptError(result_box["error"])
    return str(result_box.get("value", ""))


def run_snippet(code: str) -> dict:
    """Run an arbitrary small Python script — top-level statements, not the
    implicit-return-function-body a variable's SCRIPT uses — under the same
    restricted namespace and soft timeout as run_script, capturing anything
    printed. Used by the Python Runner utility tool (the one utility tool
    that isn't purely client-side).

    Returns {"stdout": str, "error": str | None} rather than raising, since
    a caller testing a script wants to see any output printed *before* a
    later line crashed, not just the crash message on its own.

    redirect_stdout swaps the process-wide sys.stdout, not something
    thread-local — for an infinite-loop script whose background thread
    never reaches redirect_stdout's own __exit__, that swap would never
    get undone, silently breaking print() (and anything else writing to
    stdout) for the rest of this process, not just this one call. sys.stdout
    is restored explicitly below regardless of whether the thread actually
    finished, so an abandoned thread's redirected stdout never outlives
    this function even though the thread itself does."""
    buffer = io.StringIO()

    def _run():
        try:
            with redirect_stdout(buffer):
                exec(compile(code or "", "<python-runner>", "exec"), _safe_namespace())
        except Exception as exc:  # noqa: BLE001 - surfaced to the caller, never a 500
            result_box["error"] = f"{type(exc).__name__}: {exc}"

    result_box: dict = {}
    original_stdout = sys.stdout
    thread = threading.Thread(target=_run, daemon=True)
    thread.start()
    thread.join(SCRIPT_TIMEOUT_SECONDS)
    sys.stdout = original_stdout
    if thread.is_alive():
        return {"stdout": buffer.getvalue(), "error": "Script timed out (soft limit: still running in the background)"}
    return {"stdout": buffer.getvalue(), "error": result_box.get("error")}


# Seeded once (see database.seed_builtin_variables); still just ordinary
# ApiVariable rows from there on — fully editable/deletable like any other.
DEFAULT_BUILTIN_VARIABLES = [
    {"key": "guid", "script": "return str(uuid.uuid4())", "description": "Random UUID v4"},
    {"key": "timestamp", "script": "return str(int(time.time()))", "description": "Unix time, seconds"},
    {"key": "timestamp_ms", "script": "return str(int(time.time() * 1000))", "description": "Unix time, milliseconds"},
    {"key": "iso_date", "script": "return datetime.now(timezone.utc).isoformat()", "description": "Current time, ISO 8601"},
    {"key": "random_int", "script": "return str(random.randint(0, 999999))", "description": "Random integer, 0-999999"},
]


def seed_builtin_variables(db: Session) -> None:
    """Insert the 5 default built-ins once, on an empty table. From then on
    they're ordinary rows — the user can edit, delete, or add to them
    freely, so this never runs again once at least one BUILTIN row exists."""
    if db.query(ApiVariable).filter(ApiVariable.scope == ApiVariableScope.BUILTIN).first():
        return
    for item in DEFAULT_BUILTIN_VARIABLES:
        db.add(ApiVariable(
            scope=ApiVariableScope.BUILTIN, kind=ApiVariableKind.SCRIPT,
            key=item["key"], script=item["script"], description=item["description"],
        ))
    db.commit()


def load_variables(db: Session, collection_id: int | None) -> dict[str, ApiVariable]:
    """key -> the ApiVariable that should win, respecting scope precedence."""
    resolved: dict[str, ApiVariable] = {}
    for row in db.query(ApiVariable).filter(ApiVariable.scope == ApiVariableScope.BUILTIN):
        resolved[row.key] = row
    for row in db.query(ApiVariable).filter(ApiVariable.scope == ApiVariableScope.GLOBAL):
        resolved[row.key] = row
    if collection_id is not None:
        for row in db.query(ApiVariable).filter(
            ApiVariable.scope == ApiVariableScope.COLLECTION, ApiVariable.collection_id == collection_id
        ):
            resolved[row.key] = row
    return resolved


def resolve_value(variable: ApiVariable) -> str:
    if variable.kind == ApiVariableKind.SCRIPT:
        return run_script(variable.script or "")
    return variable.value or ""


def resolve_text(text: str, variables: dict[str, ApiVariable], sensitive_values: set[str]) -> tuple[str, list[str]]:
    """Replace every {{name}} in `text`. Returns (resolved_text, errors) —
    an unresolved or errored placeholder is left literal, never silently
    dropped, and its name is added to `errors`. Any sensitive variable's
    resolved value is recorded into `sensitive_values` so the frontend can
    mask it later when rendering an export image."""
    errors: list[str] = []

    def _sub(match: re.Match) -> str:
        name = match.group(1)
        variable = variables.get(name)
        if variable is None:
            errors.append(name)
            return match.group(0)
        try:
            value = resolve_value(variable)
        except ScriptError as exc:
            errors.append(f"{name} ({exc})")
            return match.group(0)
        if variable.is_sensitive and value:
            sensitive_values.add(value)
        return value

    return VAR_PATTERN.sub(_sub, text or ""), errors


SENSITIVE_HEADER_PATTERN = re.compile(
    r"authorization|cookie|api[-_]?key|token|secret|password", re.IGNORECASE
)


def header_looks_sensitive(header_key: str) -> bool:
    return bool(SENSITIVE_HEADER_PATTERN.search(header_key or ""))
