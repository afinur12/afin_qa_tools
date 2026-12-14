"""API Client: a local Postman/Insomnia-style request builder.

Runs every request through this server (httpx), never straight from the
browser, so it rides whatever network/VPN this machine is on and never
hits browser CORS. See PLAN.md for the full feature spec this implements.
"""

import json
import re
import time as time_module
import uuid
from collections import defaultdict
from xml.dom import minidom
from xml.parsers.expat import ExpatError
from urllib.parse import quote, urlsplit

import httpx
from fastapi import APIRouter, Depends, File, Form, Request, UploadFile
from fastapi.responses import JSONResponse, Response
from sqlalchemy.orm import Session

from app.api_body import (
    FORM_MODES, RAW_CONTENT_TYPES, dump_form_rows, enabled_pairs, encode_multipart, encode_urlencoded,
    normalize_mode, parse_form_rows, urlencoded_text_to_rows, with_content_type, without_content_type,
)
from app.curl_tools import build_curl, looks_like_curl, parse_curl
from app.database import get_db
from app.flash import redirect_with_flash
from app.models import (
    ApiCollection, ApiFolder, ApiHistory, ApiRequest, ApiVariable,
    ApiVariableKind, ApiVariableScope,
)
from app.structured_io import StructuredDataError, loads, structured_response
from app.templating import templates
from app.variables import header_looks_sensitive, load_variables, resolve_text

router = APIRouter(prefix="/api-client")

MAX_HISTORY_ROWS = 500
SEND_TIMEOUT_SECONDS = 30.0


def _headers_to_json(headers: list[list[str]]) -> str:
    return json.dumps([[k, v] for k, v in headers if k])


def _headers_from_json(raw: str) -> list[list[str]]:
    try:
        return [[str(k), str(v)] for k, v in json.loads(raw or "[]")]
    except (json.JSONDecodeError, TypeError, ValueError):
        return []


def _strip_json_line_comments(text: str) -> str:
    """Removes `//`-to-end-of-line comments, the way the body editor's own
    syntax highlighting already renders them (see api_client.js's hljs JSON
    grammar, which is lenient enough to color // as a comment token even
    though it isn't valid JSON) — so `//` reads as a real "exclude this
    field" toggle instead of just cosmetically greying text that still gets
    sent verbatim and breaks the target API's JSON parser.

    Scans character by character tracking string-literal state so a // that
    is genuine string content (a URL value, say) is never touched — only a
    // outside any "..." is treated as a comment start. A comma left
    dangling before a closing ]/} by a removed line is trimmed after, since
    JSON doesn't allow trailing commas."""
    out: list[str] = []
    in_string = False
    escaped = False
    i = 0
    length = len(text)
    while i < length:
        ch = text[i]
        if in_string:
            out.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_string = False
            i += 1
            continue
        if ch == '"':
            in_string = True
            out.append(ch)
            i += 1
            continue
        if ch == "/" and i + 1 < length and text[i + 1] == "/":
            while i < length and text[i] != "\n":
                i += 1
            continue
        out.append(ch)
        i += 1
    return re.sub(r",(\s*[\]}])", r"\1", "".join(out))


def _body_for_wire(body: str) -> str:
    """What actually gets sent/stored as "what was sent" — as typed, unless
    it's JSON containing `//` comments (invalid JSON, so it'd otherwise be
    rejected outright by the target API's own parser), in which case the
    commented lines are dropped so what goes out is the valid JSON the
    comments were pointing at. A body that's already valid JSON, or isn't
    JSON at all (XML, form-encoded, a signature-checked webhook payload),
    is returned completely untouched."""
    stripped = (body or "").strip()
    if not stripped:
        return body or ""
    try:
        json.loads(stripped)
        return body  # already valid JSON — nothing to strip
    except (json.JSONDecodeError, TypeError, ValueError):
        pass
    candidate = _strip_json_line_comments(body)
    try:
        json.loads(candidate.strip())
    except (json.JSONDecodeError, TypeError, ValueError):
        return body  # not just //-comments away from valid JSON — leave it alone
    return candidate


def _beautify(text: str) -> str:
    """Pretty-print a body for storage/display when it's JSON; anything
    else (XML, form-encoded, plain text, or just not valid JSON) is left
    exactly as it was. Only touches what gets saved/shown — the bytes
    actually sent over the wire in send_request are never run through
    this, so a signature-checked webhook body isn't silently reformatted."""
    stripped = (text or "").strip()
    if not stripped:
        return text or ""
    try:
        return json.dumps(json.loads(stripped), indent=2)
    except (json.JSONDecodeError, TypeError, ValueError):
        return text


def _strip_xml_whitespace(node) -> None:
    """Drop whitespace-only text nodes, so the source's own indentation
    doesn't come back as blank lines once toprettyxml re-indents."""
    for child in list(node.childNodes):
        if child.nodeType == child.TEXT_NODE and not child.data.strip():
            node.removeChild(child)
        else:
            _strip_xml_whitespace(child)


def _beautify_xml(text: str) -> str | None:
    stripped = text.strip()
    try:
        doc = minidom.parseString(stripped.encode("utf-8"))
    except (ExpatError, ValueError):
        return None
    _strip_xml_whitespace(doc)
    lines = doc.toprettyxml(indent="  ").splitlines()[1:]  # minidom's own <?xml ?> line
    if stripped.startswith("<?xml"):
        lines.insert(0, stripped[: stripped.index("?>") + 2])  # keep the original declaration
    return "\n".join(lines)


def _beautify_response(text: str, content_type: str) -> str:
    """_beautify, plus XML (by Content-Type, or an <?xml declaration).
    HTML is never reformatted — whitespace there can change rendering.
    Display/storage only; the size reported is still the real byte count."""
    pretty = _beautify(text)
    if pretty is not text:
        return pretty
    ct = (content_type or "").lower()
    looks_xml = ("xml" in ct and "html" not in ct) or (not ct and (text or "").lstrip().startswith("<?xml"))
    if looks_xml:
        return _beautify_xml(text) or text
    return text


def _store_body(body_mode: str, body: str) -> str:
    """JSON (or not-yet-classified) bodies are pretty-printed for storage;
    text/XML/HTML and form rows are kept exactly as given."""
    return _beautify(body) if body_mode in ("json", "") else (body or "")


def _history_to_response_dict(hist: ApiHistory) -> dict:
    """Same shape /send returns, so the builder page can hand a past hit
    straight to the same renderResponse() JS used for a live Send."""
    if hist.error:
        return {"error": hist.error, "unresolved": []}
    return {
        "status": hist.response_status, "headers": _headers_from_json(hist.response_headers_json),
        "body": hist.response_body, "duration_ms": hist.duration_ms, "size_bytes": hist.response_size_bytes,
        "unresolved": [], "sensitive_values": [],
    }


def _unique_collection_name(db: Session, name: str) -> str:
    base = name or "Imported Collection"
    candidate = base
    n = 2
    while db.query(ApiCollection).filter(ApiCollection.name == candidate).first():
        candidate = f"{base} ({n})"
        n += 1
    return candidate


# ── Builder page ────────────────────────────────────────────────────────

@router.get("")
def builder(
    request: Request,
    request_id: int | None = None,
    restore_history_id: int | None = None,
    collection_id: int | None = None,
    db: Session = Depends(get_db),
):
    collections = db.query(ApiCollection).order_by(ApiCollection.name).all()

    total_folder_count = len(collections) + db.query(ApiFolder).count()
    for collection in collections:
        collection.item_count = (
            len([f for f in collection.folders if f.parent_folder_id is None])
            + len([r for r in collection.requests if r.folder_id is None])
        )
        for folder in collection.folders:
            folder.item_count = len(folder.children) + len(folder.requests)

    current = {
        "id": None, "name": "New Request", "method": "GET", "url": "", "headers": [], "body": "", "body_mode": "json",
        "collection_id": collection_id,
    }
    last_response = None
    if request_id is not None:
        saved = db.get(ApiRequest, request_id)
        if saved is not None:
            current = {
                "id": saved.id, "name": saved.name, "method": saved.method, "url": saved.url,
                "headers": _headers_from_json(saved.headers_json), "body": saved.body, "body_mode": saved.body_mode,
                "collection_id": saved.collection_id, "folder_id": saved.folder_id,
            }
            last_hit = (
                db.query(ApiHistory)
                .filter(ApiHistory.request_id == saved.id)
                .order_by(ApiHistory.id.desc())
                .first()
            )
            if last_hit is not None:
                last_response = _history_to_response_dict(last_hit)
    elif restore_history_id is not None:
        hist = db.get(ApiHistory, restore_history_id)
        if hist is not None:
            current = {
                "id": None, "name": "Restored from History", "method": hist.method, "url": hist.url,
                "headers": _headers_from_json(hist.request_headers_json), "body": hist.request_body,
                "body_mode": hist.request_body_mode, "collection_id": None,
            }

    builtin_vars = db.query(ApiVariable).filter(ApiVariable.scope == ApiVariableScope.BUILTIN).order_by(ApiVariable.key).all()
    global_vars = db.query(ApiVariable).filter(ApiVariable.scope == ApiVariableScope.GLOBAL).order_by(ApiVariable.key).all()
    collection_vars = []
    if current.get("collection_id"):
        collection_vars = (
            db.query(ApiVariable)
            .filter(ApiVariable.scope == ApiVariableScope.COLLECTION, ApiVariable.collection_id == current["collection_id"])
            .order_by(ApiVariable.key)
            .all()
        )

    # For the {{ }} autocomplete dropdown — collection-scope listed first so
    # a same-named shadow of a global/built-in shows as the one that'll
    # actually win (matches the real resolution precedence).
    all_variables = [
        {"name": v.key, "scope": "collection", "description": v.description or ""} for v in collection_vars
    ] + [
        {"name": v.key, "scope": "global", "description": v.description or ""} for v in global_vars
    ] + [
        {"name": v.key, "scope": "builtin", "description": v.description or ""} for v in builtin_vars
    ]

    return templates.TemplateResponse(
        request,
        "api_client/builder.html",
        {
            "collections": collections,
            "current": current,
            "all_variables": all_variables,
            "last_response": last_response,
            "total_folder_count": total_folder_count,
        },
    )


# ── Send / resolve ──────────────────────────────────────────────────────

# RFC 3986 gen-delims + sub-delims, plus "%" itself — every character that
# already has a structural meaning in a URL (scheme/host/path separators,
# the query string's own key=value&key=value delimiters, an existing
# percent-escape) stays exactly as typed. Only characters outside that set
# — a literal space above all, but also unicode, quotes, angle brackets,
# backticks — get percent-encoded here. The address bar deliberately shows
# values "as is" rather than pre-encoded (see api_client.js's
# encodeQueryValue), so an unsafe raw character can genuinely reach this
# point; some target servers' own URI parsers reject it outright (a plain
# space in particular), where a browser or Postman would have silently
# encoded it before ever putting it on the wire. This runs once, after
# {{variable}} substitution, on the WHOLE url string, and applies to both
# the real send and the /resolve preview so the shown curl command matches
# what's actually sent.
_URL_SAFE_CHARS = "%:/?#[]@!$&'()*+,;="


def _sanitize_url_for_wire(url: str) -> str:
    return quote(url, safe=_URL_SAFE_CHARS)


def _resolve_request(db: Session, payload: dict) -> dict:
    collection_id = payload.get("collection_id")
    variables = load_variables(db, collection_id)
    sensitive_values: set[str] = set()

    url, url_errors = resolve_text(payload.get("url", ""), variables, sensitive_values)
    url = _sanitize_url_for_wire(url)

    body_mode = normalize_mode(payload.get("body_mode"))
    raw_body = "" if body_mode == "none" else payload.get("body", "")
    body_errors: list[str] = []
    if body_mode in FORM_MODES:
        # Resolved per field, before encoding, so a substituted value with
        # "&", "=" or a space in it is encoded as part of that one value.
        rows = parse_form_rows(raw_body)
        for row in rows:
            if not row["enabled"]:
                continue
            row["key"], k_err = resolve_text(row["key"], variables, sensitive_values)
            row["value"], v_err = resolve_text(row["value"], variables, sensitive_values)
            body_errors += k_err + v_err
        body = dump_form_rows(rows)
    else:
        body, body_errors = resolve_text(raw_body, variables, sensitive_values)

    headers: list[list[str]] = []
    header_errors: list[str] = []
    for key, value in payload.get("headers", []):
        r_key, k_err = resolve_text(key, variables, sensitive_values)
        r_val, v_err = resolve_text(value, variables, sensitive_values)
        header_errors += k_err + v_err
        if r_key:
            headers.append([r_key, r_val])
            if header_looks_sensitive(r_key) and r_val:
                sensitive_values.add(r_val)

    errors = sorted(set(url_errors + body_errors + header_errors))
    return {
        "method": (payload.get("method") or "GET").upper(),
        "url": url, "headers": headers, "body": body, "body_mode": body_mode,
        "errors": errors, "sensitive_values": sorted(sensitive_values),
    }


def _prepare_wire(resolved: dict) -> dict:
    """Turn a resolved request's body (per its body_mode) into what really
    goes out: the final headers (with any automatic Content-Type), the
    bytes, the text history stores, and the matching curl command."""
    method, url, headers, mode = resolved["method"], resolved["url"], resolved["headers"], resolved["body_mode"]

    if mode in FORM_MODES:
        pairs = enabled_pairs(parse_form_rows(resolved["body"]))
        wire = {"headers": headers, "content": None, "history_body": resolved["body"], "curl": build_curl(method, url, headers)}
        if pairs and mode == "urlencoded":
            wire["headers"] = with_content_type(headers, "application/x-www-form-urlencoded")
            wire["content"] = encode_urlencoded(pairs).encode("utf-8")
            wire["curl"] = build_curl(method, url, wire["headers"], urlencoded=pairs)
        elif pairs:
            wire["content"], content_type = encode_multipart(pairs)
            wire["headers"] = with_content_type(headers, content_type, replace=True)
            # curl generates its own boundary, so a fixed one here would clash.
            wire["curl"] = build_curl(method, url, without_content_type(headers), multipart=pairs)
        return wire

    # //-comment stripping is a JSON-only convenience ("" = a request saved
    # before body modes existed, which was always treated that way).
    wire_body = _body_for_wire(resolved["body"]) if mode in ("json", "") else resolved["body"]
    if wire_body and mode in RAW_CONTENT_TYPES:
        headers = with_content_type(headers, RAW_CONTENT_TYPES[mode])
    return {
        "headers": headers,
        "content": wire_body.encode("utf-8") if wire_body else None,
        "history_body": _beautify(wire_body),
        "curl": build_curl(method, url, headers, wire_body),
    }


@router.post("/resolve")
async def resolve_request(request: Request, db: Session = Depends(get_db)):
    payload = await request.json()
    resolved = _resolve_request(db, payload)
    resolved["curl"] = _prepare_wire(resolved)["curl"]
    return JSONResponse(resolved)


@router.post("/parse-curl")
async def parse_curl_route(request: Request):
    payload = await request.json()
    text = payload.get("text", "")
    if not looks_like_curl(text):
        return JSONResponse({"matched": False})
    parsed = parse_curl(text)
    content_type = next((v.lower() for k, v in parsed["headers"] if k.lower() == "content-type"), "")
    if not parsed["body_mode"] and parsed["body"] and "x-www-form-urlencoded" in content_type:
        parsed["body_mode"] = "urlencoded"
        parsed["body"] = dump_form_rows(urlencoded_text_to_rows(parsed["body"]))
    return JSONResponse({"matched": True, **parsed})


@router.post("/send")
async def send_request(request: Request, db: Session = Depends(get_db)):
    payload = await request.json()
    resolved = _resolve_request(db, payload)
    wire = _prepare_wire(resolved)

    history = ApiHistory(
        request_id=payload.get("request_id"),
        method=resolved["method"], url=resolved["url"],
        request_headers_json=_headers_to_json(wire["headers"]), request_body=wire["history_body"],
        request_body_mode=resolved["body_mode"],
    )

    if resolved["errors"] and not resolved["url"]:
        history.error = f"Unresolved variables: {', '.join(resolved['errors'])}"
        db.add(history)
        _prune_history(db)
        db.commit()
        return JSONResponse({"error": history.error, "unresolved": resolved["errors"]}, status_code=200)

    started = time_module.perf_counter()
    try:
        # verify=False: every target this hits is an internal SIT/dev host
        # reached over VPN (see the page's own "rides your VPN" tagline),
        # almost always behind a self-signed or internal-CA certificate —
        # the same reason Postman/Insomnia ship an "SSL verification" toggle
        # that teams routinely turn off for exactly this kind of endpoint.
        #
        # follow_redirects=False: matches Postman/Insomnia/curl's own
        # default. Auto-following silently swaps the 3xx response this tool
        # actually hit for whatever page the redirect eventually lands on —
        # the opposite of what testing an endpoint that's SUPPOSED to
        # redirect (e.g. an OAuth /authorize call, where the Location
        # header's value is the entire point of the test) needs to see.
        async with httpx.AsyncClient(timeout=SEND_TIMEOUT_SECONDS, follow_redirects=False, verify=False) as client:
            resp = await client.request(
                resolved["method"], resolved["url"],
                headers={k: v for k, v in wire["headers"]},
                content=wire["content"],
            )
        duration_ms = int((time_module.perf_counter() - started) * 1000)
        # Beautified for storage/display only — response_size_bytes below
        # still reflects the real wire size, not this reformatted text.
        body_text = _beautify_response(resp.text, resp.headers.get("content-type", ""))
        history.response_status = resp.status_code
        history.response_headers_json = _headers_to_json(list(resp.headers.items()))
        history.response_body = body_text
        history.duration_ms = duration_ms
        history.response_size_bytes = len(resp.content)
        db.add(history)
        _prune_history(db)
        db.commit()
        return JSONResponse({
            "status": resp.status_code, "headers": list(resp.headers.items()),
            "body": body_text, "duration_ms": duration_ms, "size_bytes": len(resp.content),
            "unresolved": resolved["errors"], "sensitive_values": resolved["sensitive_values"],
        })
    except httpx.HTTPError as exc:
        history.error = _describe_send_error(exc, resolved["url"])
        db.add(history)
        _prune_history(db)
        db.commit()
        return JSONResponse({"error": history.error, "unresolved": resolved["errors"]}, status_code=200)


def _describe_send_error(exc: Exception, url: str) -> str:
    """Why a send failed, in words. httpx often gives an empty message (a
    dropped connection, a refused one), so look for the reason further down
    the cause chain, and failing that say what that kind of failure usually
    means, naming the host."""
    host = urlsplit(url).netloc or url
    reason = ""
    error = exc
    seen = set()
    while error is not None and id(error) not in seen and not reason:
        seen.add(id(error))
        reason = str(error).strip()
        error = error.__cause__ or error.__context__
    if reason:
        return f"{type(exc).__name__}: {reason} ({host})"
    if isinstance(exc, httpx.ConnectError):
        hint = f"couldn't connect to {host}. Check that the VPN is connected and the host name and port are right."
    elif isinstance(exc, httpx.TimeoutException):
        hint = f"no answer from {host} within {int(SEND_TIMEOUT_SECONDS)} seconds."
    elif isinstance(exc, (httpx.ReadError, httpx.RemoteProtocolError, httpx.WriteError)):
        hint = (f"{host} closed the connection without a response. Check http vs https, that the VPN or "
                "proxy isn't dropping the call, and that the server is up.")
    else:
        hint = f"the request to {host} failed."
    return f"{type(exc).__name__}: {hint}"


def _prune_history(db: Session) -> None:
    total = db.query(ApiHistory).count()
    if total > MAX_HISTORY_ROWS:
        stale_ids = [
            row.id for row in
            db.query(ApiHistory.id).order_by(ApiHistory.id.asc()).limit(total - MAX_HISTORY_ROWS)
        ]
        db.query(ApiHistory).filter(ApiHistory.id.in_(stale_ids)).delete(synchronize_session=False)


# ── Collections ─────────────────────────────────────────────────────────

@router.post("/collections")
def create_collection(request: Request, name: str = Form(...), db: Session = Depends(get_db)):
    name = name.strip() or "Untitled Collection"
    collection = ApiCollection(name=name)
    db.add(collection)
    db.commit()
    db.refresh(collection)
    return redirect_with_flash(f"/api-client?collection_id={collection.id}", f'Collection "{collection.name}" created.')


@router.post("/collections/{collection_id}/edit")
def rename_collection(request: Request, collection_id: int, name: str = Form(...), db: Session = Depends(get_db)):
    collection = db.get(ApiCollection, collection_id)
    if collection is None:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    collection.name = name.strip() or collection.name
    db.commit()
    return redirect_with_flash("/api-client", f'Collection renamed to "{collection.name}".')


@router.post("/collections/{collection_id}/delete")
def delete_collection(request: Request, collection_id: int, db: Session = Depends(get_db)):
    collection = db.get(ApiCollection, collection_id)
    if collection is None:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    name = collection.name
    db.query(ApiVariable).filter(ApiVariable.collection_id == collection_id).delete(synchronize_session=False)
    db.query(ApiRequest).filter(ApiRequest.collection_id == collection_id).delete(synchronize_session=False)
    db.query(ApiFolder).filter(ApiFolder.collection_id == collection_id).delete(synchronize_session=False)
    db.delete(collection)
    db.commit()
    return redirect_with_flash("/api-client", f'Collection "{name}" deleted.', category="danger")


def _request_to_postman_item(r: ApiRequest) -> dict:
    item: dict = {
        "name": r.name,
        "request": {
            "method": r.method,
            "header": [{"key": k, "value": v, "type": "text"} for k, v in _headers_from_json(r.headers_json)],
            "url": r.url,
        },
        "response": [],
    }
    mode = r.body_mode
    if mode in FORM_MODES:
        rows = parse_form_rows(r.body)
        if rows:
            key = "urlencoded" if mode == "urlencoded" else "formdata"
            item["request"]["body"] = {"mode": key, key: [
                {"key": row["key"], "value": row["value"], "description": row["description"], "type": "text",
                 **({} if row["enabled"] else {"disabled": True})}
                for row in rows
            ]}
    elif r.body and mode != "none":
        language = mode if mode in RAW_CONTENT_TYPES else "json"
        item["request"]["body"] = {"mode": "raw", "raw": r.body, "options": {"raw": {"language": language}}}
    return item


def _folder_to_postman_item(folder: ApiFolder, children_by_parent: dict, requests_by_folder: dict) -> dict:
    return {
        "name": folder.name,
        "item": [
            *[_folder_to_postman_item(child, children_by_parent, requests_by_folder) for child in children_by_parent.get(folder.id, [])],
            *[_request_to_postman_item(r) for r in requests_by_folder.get(folder.id, [])],
        ],
    }


@router.get("/collections/{collection_id}/export")
def export_collection(collection_id: int, format: str = "json", db: Session = Depends(get_db)):
    collection = db.get(ApiCollection, collection_id)
    if collection is None:
        return Response(status_code=404)

    children_by_parent: dict = defaultdict(list)
    for f in collection.folders:
        children_by_parent[f.parent_folder_id].append(f)
    requests_by_folder: dict = defaultdict(list)
    for r in collection.requests:
        requests_by_folder[r.folder_id].append(r)

    # A real Postman Collection v2.1 export (not our own schema) — so the
    # file round-trips through Postman itself, not just back into this app.
    data = {
        "info": {
            "_postman_id": str(uuid.uuid4()),
            "name": collection.name,
            "schema": "https://schema.getpostman.com/json/collection/v2.1.0/collection.json",
        },
        "item": [
            *[_folder_to_postman_item(f, children_by_parent, requests_by_folder) for f in children_by_parent.get(None, [])],
            *[_request_to_postman_item(r) for r in requests_by_folder.get(None, [])],
        ],
    }
    filename = "".join(c if c.isalnum() or c in "-_ " else "_" for c in collection.name).strip() or "collection"
    return structured_response(
        data, f"{filename}.postman_collection.json", format,
        lambda name: f'attachment; filename="{name}"',
    )


def _postman_url(url_field) -> str:
    if isinstance(url_field, dict):
        return url_field.get("raw", "") or ""
    return url_field or ""


def _postman_body(body_field: dict) -> tuple[str, str]:
    """(body_mode, body) for a Postman request body."""
    mode = body_field.get("mode")
    if mode == "raw":
        language = ((body_field.get("options") or {}).get("raw") or {}).get("language", "")
        # No language given (older exports) -> "" so the builder infers one.
        return (language if language in RAW_CONTENT_TYPES else ""), body_field.get("raw", "")
    if mode in ("urlencoded", "formdata"):
        rows = [
            {"key": p.get("key", "") or "", "value": p.get("value", "") or "",
             "description": p.get("description", "") or "", "enabled": not p.get("disabled")}
            for p in body_field.get(mode, []) or []
            if p.get("type", "text") == "text"  # file fields can't be replayed
        ]
        return mode, dump_form_rows(rows)
    if mode == "graphql":
        return "text", (body_field.get("graphql") or {}).get("query", "")
    return "", ""


def _import_postman_items(db: Session, collection_id: int, items: list, folder_id: int | None) -> None:
    """Postman's "item" array mixes folders (nested "item") and requests
    ("request") at every level — walk it recursively, mirroring that shape
    onto our flat ApiFolder/ApiRequest tables."""
    for item in items:
        if "item" in item:
            folder = ApiFolder(collection_id=collection_id, name=item.get("name", "Folder"), parent_folder_id=folder_id)
            db.add(folder)
            db.flush()
            _import_postman_items(db, collection_id, item.get("item", []), folder.id)
        elif "request" in item:
            req = item["request"]
            if isinstance(req, str):
                method, url, headers, body_mode, body = "GET", req, [], "", ""
            else:
                method = (req.get("method") or "GET").upper()
                url = _postman_url(req.get("url", ""))
                headers = [[h.get("key", ""), h.get("value", "")] for h in req.get("header", []) or [] if not h.get("disabled")]
                body_mode, body = _postman_body(req.get("body") or {})
            db.add(ApiRequest(
                collection_id=collection_id, folder_id=folder_id,
                name=item.get("name", "Request"), method=method, url=url,
                headers_json=_headers_to_json(headers), body=_store_body(body_mode, body), body_mode=body_mode,
            ))


@router.post("/collections/import")
async def import_collection(request: Request, file: UploadFile = File(...), db: Session = Depends(get_db)):
    raw = await file.read()
    try:
        data = loads(raw)
    except StructuredDataError as exc:
        return redirect_with_flash("/api-client", str(exc), category="danger")

    if "item" in data and "info" in data:
        # A Postman collection export (v2.0/v2.1) — a different shape
        # entirely from our own export, not just different field names.
        collection = ApiCollection(name=_unique_collection_name(db, (data.get("info") or {}).get("name", "Imported Collection")))
        db.add(collection)
        db.flush()
        _import_postman_items(db, collection.id, data.get("item", []), None)
        db.commit()
        return redirect_with_flash(f"/api-client?collection_id={collection.id}", f'Imported "{collection.name}".')

    collection = ApiCollection(name=_unique_collection_name(db, data.get("name", "Imported Collection")))
    db.add(collection)
    db.flush()

    ref_to_folder_id: dict[int, int] = {}
    for f in data.get("folders", []):
        parent_ref = f.get("parent_id_ref")
        folder = ApiFolder(
            collection_id=collection.id, name=f.get("name", "Folder"),
            parent_folder_id=ref_to_folder_id.get(parent_ref) if parent_ref is not None else None,
        )
        db.add(folder)
        db.flush()
        ref_to_folder_id[f.get("id_ref")] = folder.id

    for r in data.get("requests", []):
        folder_ref = r.get("folder_id_ref")
        db.add(ApiRequest(
            collection_id=collection.id, folder_id=ref_to_folder_id.get(folder_ref) if folder_ref is not None else None,
            name=r.get("name", "Request"), method=r.get("method", "GET"), url=r.get("url", ""),
            headers_json=_headers_to_json(r.get("headers", [])),
            body=_store_body(normalize_mode(r.get("body_mode")), r.get("body", "")), body_mode=normalize_mode(r.get("body_mode")),
        ))
    db.commit()
    return redirect_with_flash(f"/api-client?collection_id={collection.id}", f'Imported "{collection.name}".')


# ── Folders ─────────────────────────────────────────────────────────────

@router.post("/folders")
def create_folder(
    request: Request, collection_id: int = Form(...), name: str = Form(...),
    parent_folder_id: str = Form(""), db: Session = Depends(get_db),
):
    collection = db.get(ApiCollection, collection_id)
    if collection is None:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    folder = ApiFolder(
        collection_id=collection_id, name=name.strip() or "Folder",
        parent_folder_id=int(parent_folder_id) if parent_folder_id else None,
    )
    db.add(folder)
    db.commit()
    return redirect_with_flash(f"/api-client?collection_id={collection_id}", f'Folder "{folder.name}" created.')


@router.post("/folders/{folder_id}/edit")
def rename_folder(request: Request, folder_id: int, name: str = Form(...), db: Session = Depends(get_db)):
    folder = db.get(ApiFolder, folder_id)
    if folder is None:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    folder.name = name.strip() or folder.name
    db.commit()
    return redirect_with_flash(f"/api-client?collection_id={folder.collection_id}", f'Folder renamed to "{folder.name}".')


def _delete_folder_recursive(db: Session, folder: ApiFolder) -> None:
    for child in list(folder.children):
        _delete_folder_recursive(db, child)
    db.query(ApiRequest).filter(ApiRequest.folder_id == folder.id).delete(synchronize_session=False)
    db.delete(folder)


@router.post("/folders/{folder_id}/delete")
def delete_folder(request: Request, folder_id: int, db: Session = Depends(get_db)):
    folder = db.get(ApiFolder, folder_id)
    if folder is None:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    collection_id = folder.collection_id
    name = folder.name
    _delete_folder_recursive(db, folder)
    db.commit()
    return redirect_with_flash(f"/api-client?collection_id={collection_id}", f'Folder "{name}" deleted.', category="danger")


# ── Requests ────────────────────────────────────────────────────────────

@router.post("/requests")
def create_request(
    request: Request, collection_id: int = Form(...), name: str = Form(...),
    method: str = Form("GET"), url: str = Form(""), headers_json: str = Form("[]"),
    body: str = Form(""), body_mode: str = Form(""), folder_id: str = Form(""), db: Session = Depends(get_db),
):
    collection = db.get(ApiCollection, collection_id)
    if collection is None:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    saved = ApiRequest(
        collection_id=collection_id, folder_id=int(folder_id) if folder_id else None,
        name=name.strip() or "Untitled Request", method=method.upper(), url=url,
        headers_json=_headers_to_json(_headers_from_json(headers_json)),
        body=_store_body(normalize_mode(body_mode), body), body_mode=normalize_mode(body_mode),
    )
    db.add(saved)
    db.commit()
    db.refresh(saved)
    return redirect_with_flash(f"/api-client?request_id={saved.id}", f'"{saved.name}" saved.')


@router.post("/requests/{request_id}/edit")
def update_request(
    request: Request, request_id: int, name: str = Form(...), method: str = Form("GET"),
    url: str = Form(""), headers_json: str = Form("[]"), body: str = Form(""),
    body_mode: str | None = Form(None), db: Session = Depends(get_db),
):
    saved = db.get(ApiRequest, request_id)
    if saved is None:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    saved.name = name.strip() or saved.name
    saved.method = method.upper()
    saved.url = url
    saved.headers_json = _headers_to_json(_headers_from_json(headers_json))
    if body_mode is not None:  # older clients don't send it, so keep what's stored
        saved.body_mode = normalize_mode(body_mode)
    saved.body = _store_body(saved.body_mode, body)
    db.commit()
    return redirect_with_flash(f"/api-client?request_id={saved.id}", f'"{saved.name}" saved.')


@router.post("/requests/{request_id}/rename")
def rename_request(request: Request, request_id: int, name: str = Form(...), db: Session = Depends(get_db)):
    saved = db.get(ApiRequest, request_id)
    if saved is None:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    saved.name = name.strip() or saved.name
    db.commit()
    return redirect_with_flash(f"/api-client?request_id={saved.id}", f'Request renamed to "{saved.name}".')


@router.post("/requests/{request_id}/move")
def move_request(
    request: Request, request_id: int,
    collection_id: int = Form(...), folder_id: str = Form(""),
    db: Session = Depends(get_db),
):
    """Drag-and-drop target in the Collections drawer (see api_client.js)
    — called via fetch, so a plain status code is all the caller reads."""
    saved = db.get(ApiRequest, request_id)
    if saved is None:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    collection = db.get(ApiCollection, collection_id)
    if collection is None:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    folder = db.get(ApiFolder, int(folder_id)) if folder_id.strip() else None
    if folder_id.strip() and (folder is None or folder.collection_id != collection_id):
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    saved.collection_id = collection_id
    saved.folder_id = folder.id if folder else None
    # Land at the end of the destination list rather than keeping whatever
    # position it had in its old one, which could drop it in the middle at
    # random once that list has its own meaningful order.
    siblings = folder.requests if folder else [
        r for r in db.query(ApiRequest).filter(
            ApiRequest.collection_id == collection_id, ApiRequest.folder_id.is_(None)
        ).all()
    ]
    other_positions = [r.position for r in siblings if r.id != saved.id]
    saved.position = (max(other_positions) + 1) if other_positions else 0
    db.commit()
    return Response(status_code=204)


@router.post("/requests/reorder")
def reorder_requests(
    request: Request, collection_id: int = Form(...), folder_id: str = Form(""), order: str = Form(...),
    db: Session = Depends(get_db),
):
    """Persist a new request order within one folder (or a collection's
    root list). ``order`` is a comma-separated list of request ids in
    their new order — see api_client.js's tree drag-to-reorder."""
    folder = db.get(ApiFolder, int(folder_id)) if folder_id.strip() else None
    if folder_id.strip() and (folder is None or folder.collection_id != collection_id):
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)

    siblings = folder.requests if folder else [
        r for r in db.query(ApiRequest).filter(
            ApiRequest.collection_id == collection_id, ApiRequest.folder_id.is_(None)
        ).all()
    ]
    by_id = {r.id: r for r in siblings}
    try:
        requested = [int(value) for value in order.split(",") if value.strip()]
    except ValueError:
        return Response(status_code=422)
    if sorted(requested) != sorted(by_id):
        return Response(status_code=422)

    for position, req_id in enumerate(requested):
        by_id[req_id].position = position
    db.commit()
    return Response(status_code=204)


@router.post("/requests/{request_id}/delete")
def delete_request(request: Request, request_id: int, db: Session = Depends(get_db)):
    saved = db.get(ApiRequest, request_id)
    if saved is None:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    collection_id = saved.collection_id
    name = saved.name
    db.delete(saved)
    db.commit()
    return redirect_with_flash(f"/api-client?collection_id={collection_id}", f'"{name}" deleted.', category="danger")


# ── Variables (dedicated page: global + collection) ─────────────────────

@router.get("/variables")
def variables_page(request: Request, collection_id: int | None = None, db: Session = Depends(get_db)):
    global_vars = db.query(ApiVariable).filter(ApiVariable.scope == ApiVariableScope.GLOBAL).order_by(ApiVariable.key).all()
    collections = db.query(ApiCollection).order_by(ApiCollection.name).all()
    selected_collection = db.get(ApiCollection, collection_id) if collection_id else None
    collection_vars = []
    if selected_collection is not None:
        collection_vars = (
            db.query(ApiVariable)
            .filter(ApiVariable.scope == ApiVariableScope.COLLECTION, ApiVariable.collection_id == selected_collection.id)
            .order_by(ApiVariable.key)
            .all()
        )
    return templates.TemplateResponse(
        request,
        "api_client/variables.html",
        {
            "global_vars": global_vars,
            "collections": collections,
            "selected_collection": selected_collection,
            "collection_vars": collection_vars,
        },
    )


@router.post("/variables")
def create_variable(
    request: Request, scope: str = Form(...), key: str = Form(...), kind: str = Form("VALUE"),
    value: str = Form(""), script: str = Form(""), description: str = Form(""),
    is_sensitive: str = Form(""), collection_id: str = Form(""), db: Session = Depends(get_db),
):
    scope_enum = ApiVariableScope(scope)
    scoped_collection_id = int(collection_id) if collection_id and scope_enum == ApiVariableScope.COLLECTION else None
    key = key.strip()

    # The DB's UniqueConstraint("scope", "collection_id", "key") can't catch
    # this on its own: collection_id is NULL for every GLOBAL/BUILTIN
    # variable, and SQL treats each NULL as distinct from every other NULL,
    # so the constraint silently allows duplicate global/built-in names. A
    # double-submit (e.g. a fast double-click) needs this explicit check.
    existing = (
        db.query(ApiVariable)
        .filter(ApiVariable.scope == scope_enum, ApiVariable.collection_id == scoped_collection_id, ApiVariable.key == key)
        .first()
    )
    if existing is not None:
        return redirect_with_flash(
            "/api-client/variables/builtin" if scope_enum == ApiVariableScope.BUILTIN
            else (f"/api-client/variables?collection_id={scoped_collection_id}" if scoped_collection_id else "/api-client/variables"),
            f'{{{{{key}}}}} already exists in this scope.', category="danger",
        )

    variable = ApiVariable(
        scope=scope_enum, collection_id=scoped_collection_id,
        key=key, kind=ApiVariableKind(kind), value=value or None, script=script or None,
        description=description.strip() or None, is_sensitive=bool(is_sensitive),
    )
    db.add(variable)
    db.commit()
    return _variable_redirect(variable)


@router.post("/variables/{variable_id}/edit")
def update_variable(
    request: Request, variable_id: int, key: str = Form(...), kind: str = Form("VALUE"),
    value: str = Form(""), script: str = Form(""), description: str = Form(""),
    is_sensitive: str = Form(""), db: Session = Depends(get_db),
):
    variable = db.get(ApiVariable, variable_id)
    if variable is None:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    variable.key = key.strip() or variable.key
    variable.kind = ApiVariableKind(kind)
    variable.value = value or None
    variable.script = script or None
    variable.description = description.strip() or None
    variable.is_sensitive = bool(is_sensitive)
    db.commit()
    return _variable_redirect(variable)


@router.post("/variables/{variable_id}/delete")
def delete_variable(request: Request, variable_id: int, db: Session = Depends(get_db)):
    variable = db.get(ApiVariable, variable_id)
    if variable is None:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    scope = variable.scope
    collection_id = variable.collection_id
    db.delete(variable)
    db.commit()
    if scope == ApiVariableScope.BUILTIN:
        target = "/api-client/variables/builtin"
    elif collection_id:
        target = f"/api-client/variables?collection_id={collection_id}"
    else:
        target = "/api-client/variables"
    return redirect_with_flash(target, "Variable deleted.", category="danger")


def _variable_redirect(variable: ApiVariable):
    if variable.scope == ApiVariableScope.BUILTIN:
        return redirect_with_flash("/api-client/variables/builtin", f"{{{{{variable.key}}}}} saved.")
    target = f"/api-client/variables?collection_id={variable.collection_id}" if variable.collection_id else "/api-client/variables"
    return redirect_with_flash(target, f"{{{{{variable.key}}}}} saved.")


# ── Built-in Variables page ─────────────────────────────────────────────

@router.get("/variables/builtin")
def builtin_variables(request: Request, db: Session = Depends(get_db)):
    variables = db.query(ApiVariable).filter(ApiVariable.scope == ApiVariableScope.BUILTIN).order_by(ApiVariable.key).all()
    return templates.TemplateResponse(request, "api_client/builtin_variables.html", {"variables": variables})


@router.post("/variables/builtin")
def create_builtin_variable(
    request: Request, key: str = Form(...), kind: str = Form("SCRIPT"), value: str = Form(""),
    script: str = Form(""), description: str = Form(""), db: Session = Depends(get_db),
):
    key = key.strip()
    # Same NULL-collision reason as create_variable: collection_id is always
    # NULL here, so the DB's UniqueConstraint can't be trusted to reject a
    # double-submit on its own.
    if db.query(ApiVariable).filter(ApiVariable.scope == ApiVariableScope.BUILTIN, ApiVariable.key == key).first():
        return redirect_with_flash("/api-client/variables/builtin", f'{{{{{key}}}}} already exists.', category="danger")

    db.add(ApiVariable(
        scope=ApiVariableScope.BUILTIN, key=key, kind=ApiVariableKind(kind),
        value=value or None, script=script or None, description=description.strip() or None,
    ))
    db.commit()
    return redirect_with_flash("/api-client/variables/builtin", f"{{{{{key}}}}} added.")


# ── History ─────────────────────────────────────────────────────────────

@router.get("/history")
def history_list(request: Request, db: Session = Depends(get_db)):
    rows = db.query(ApiHistory).order_by(ApiHistory.id.desc()).limit(200).all()
    return templates.TemplateResponse(request, "api_client/history.html", {"rows": rows})


@router.get("/history/{history_id}")
def history_detail(request: Request, history_id: int, db: Session = Depends(get_db)):
    row = db.get(ApiHistory, history_id)
    if row is None:
        return templates.TemplateResponse(request, "not_found.html", {}, status_code=404)
    return templates.TemplateResponse(
        request, "api_client/history_detail.html",
        {
            "row": row, "headers": _headers_from_json(row.request_headers_json),
            "response_headers": _headers_from_json(row.response_headers_json),
            "form_rows": parse_form_rows(row.request_body) if row.request_body_mode in FORM_MODES else None,
        },
    )


@router.post("/history/{history_id}/delete")
def delete_history_row(request: Request, history_id: int, db: Session = Depends(get_db)):
    row = db.get(ApiHistory, history_id)
    if row is not None:
        db.delete(row)
        db.commit()
    return redirect_with_flash("/api-client/history", "Removed from history.", category="danger")


@router.post("/history/clear")
def clear_history(request: Request, db: Session = Depends(get_db)):
    db.query(ApiHistory).delete(synchronize_session=False)
    db.commit()
    return redirect_with_flash("/api-client/history", "History cleared.", category="danger")
