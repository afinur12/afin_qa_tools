import json

import httpx

import app.routers.api_client as api_client_module
from app.models import ApiCollection, ApiFolder, ApiRequest
from app.routers.api_client import _body_for_wire, _strip_json_line_comments
from app.templating import APP_VERSION


def _make_collection(db, name="Collection A"):
    collection = ApiCollection(name=name)
    db.add(collection)
    db.commit()
    db.refresh(collection)
    return collection


def _make_folder(db, collection, name="Folder A", parent=None):
    folder = ApiFolder(collection_id=collection.id, name=name, parent_folder_id=parent.id if parent else None)
    db.add(folder)
    db.commit()
    db.refresh(folder)
    return folder


def _make_request(db, collection, name="Req A", folder=None):
    saved = ApiRequest(
        collection_id=collection.id, folder_id=folder.id if folder else None,
        name=name, method="GET", url="https://example.com",
    )
    db.add(saved)
    db.commit()
    db.refresh(saved)
    return saved


def test_item_counts_rendered_for_collections_and_folders(client, db_session):
    collection = _make_collection(db_session, "Collection A")
    folder = _make_folder(db_session, collection, "Folder A")
    _make_folder(db_session, collection, "Folder B", parent=folder)
    _make_request(db_session, collection, "Req at root", folder=None)
    _make_request(db_session, collection, "Req in folder", folder=folder)

    page = client.get("/api-client").text
    # Collection A: 1 direct sub-folder (Folder A) + 1 direct request (Req at root) = 2
    # Folder A: 1 direct sub-folder (Folder B) + 1 direct request (Req in folder) = 2
    assert page.count('data-ac-tree-count="2"') == 2
    # Folder B: 0 children
    assert 'data-ac-tree-count="0"' in page
    # Total: 1 collection + 2 folders (Folder A, Folder B) = 3
    assert "3 FOLDERS" in page


def test_ac_code_textarea_css_beats_the_generic_field_textarea_rule(client):
    # Regression guard for a real bug: the variable Script field's textarea
    # sits inside a `.field` wrapper (for its label), and `.field textarea`
    # (specificity 0,1,1) silently overrode a bare `.ac-code-textarea`
    # (0,1,0) — reverting it to the generic bordered/sans-serif field style
    # while its overlay stayed correctly styled, drifting the two out of
    # character-for-character alignment from the very first word. The CSS
    # source-string check can't verify real specificity, but it does catch
    # someone reverting the qualified selector back to the bare class.
    css = client.get("/static/css/style.css").text
    assert ".ac-code-editor .ac-code-editor-inner .ac-code-textarea {" in css
    assert ".ac-code-editor .ac-code-editor-inner .ac-code-textarea:focus {" in css


def test_ac_kv_bulk_css_declares_no_display_property(client):
    # Regression guard for a real bug: .ac-kv-bulk (the Bulk Edit textarea)
    # is toggled purely via the `hidden` attribute (JS sets/clears it), but
    # its rule declared `display: block` unconditionally — author CSS
    # always beats the browser's own `[hidden] { display: none }` default
    # regardless of specificity, so that declaration permanently defeated
    # `hidden` and both the table and the bulk textarea rendered at once no
    # matter which mode was active. A crude source check (no CSS parser
    # here), but it does catch a `display:` declaration creeping back in.
    css = client.get("/static/css/style.css").text
    start = css.index(".ac-kv-bulk {")
    end = css.index("}", start)
    rule_body = css[start:end]
    assert "display" not in rule_body


def test_builder_page_exposes_bulk_edit_toggles_and_body_toolbar(client):
    page = client.get("/api-client").text
    assert 'data-ac-kv-mode="params"' in page
    assert 'data-ac-kv-mode="headers"' in page
    assert 'data-ac-kv-bulk="params"' in page
    assert 'data-ac-kv-bulk="headers"' in page
    assert 'data-ac-kv-mode-btn="table"' in page
    assert 'data-ac-kv-mode-btn="bulk"' in page
    assert "data-ac-body-copy" in page
    assert "data-ac-body-beautify" in page


def test_api_client_js_wires_up_bulk_edit_and_body_toolbar(client):
    resp = client.get("/static/js/api_client.js")
    assert resp.status_code == 200
    assert "initKvBulkMode" in resp.text
    assert "data-ac-body-beautify" in resp.text
    assert "data-ac-body-copy" in resp.text


def test_move_request_into_folder_updates_folder_and_collection(client, db_session):
    source_collection = _make_collection(db_session, "Source")
    dest_collection = _make_collection(db_session, "Dest")
    dest_folder = _make_folder(db_session, dest_collection, "Dest Folder")
    saved = _make_request(db_session, source_collection, "My Request")

    response = client.post(
        f"/api-client/requests/{saved.id}/move",
        data={"collection_id": dest_collection.id, "folder_id": dest_folder.id},
    )
    assert response.status_code == 204

    db_session.expire_all()
    moved = db_session.get(ApiRequest, saved.id)
    assert moved.collection_id == dest_collection.id
    assert moved.folder_id == dest_folder.id


def test_move_request_to_collection_root_clears_folder(client, db_session):
    collection = _make_collection(db_session)
    folder = _make_folder(db_session, collection)
    saved = _make_request(db_session, collection, folder=folder)

    response = client.post(
        f"/api-client/requests/{saved.id}/move",
        data={"collection_id": collection.id, "folder_id": ""},
    )
    assert response.status_code == 204

    db_session.expire_all()
    moved = db_session.get(ApiRequest, saved.id)
    assert moved.folder_id is None


def test_move_request_rejects_folder_from_a_different_collection(client, db_session):
    collection_a = _make_collection(db_session, "A")
    collection_b = _make_collection(db_session, "B")
    folder_in_b = _make_folder(db_session, collection_b)
    saved = _make_request(db_session, collection_a)

    response = client.post(
        f"/api-client/requests/{saved.id}/move",
        data={"collection_id": collection_a.id, "folder_id": folder_in_b.id},
    )
    assert response.status_code == 404


def test_move_request_returns_404_for_unknown_request(client, db_session):
    collection = _make_collection(db_session)
    response = client.post(
        "/api-client/requests/999999/move",
        data={"collection_id": collection.id, "folder_id": ""},
    )
    assert response.status_code == 404


def test_strip_json_line_comments_removes_commented_lines():
    body = '{\n  "a": 1,\n  // "b": 2,\n  "c": 3\n}'
    result = json.loads(_strip_json_line_comments(body))
    assert result == {"a": 1, "c": 3}


def test_strip_json_line_comments_drops_dangling_trailing_comma():
    # The commented-out line is the last array item — naively deleting it
    # would leave a trailing comma before the closing bracket.
    body = '{\n  "attrs": [\n    "A",\n    // "B"\n  ]\n}'
    result = json.loads(_strip_json_line_comments(body))
    assert result == {"attrs": ["A"]}


def test_strip_json_line_comments_preserves_slashes_inside_strings():
    body = '{\n  // "excluded": 1,\n  "url": "https://example.com/a//b"\n}'
    result = json.loads(_strip_json_line_comments(body))
    assert result == {"url": "https://example.com/a//b"}


def test_body_for_wire_leaves_already_valid_json_untouched():
    body = '{"url": "https://example.com"}'
    assert _body_for_wire(body) == body


def test_body_for_wire_leaves_non_json_untouched():
    body = "<note>// not a comment</note>"
    assert _body_for_wire(body) == body


def test_body_for_wire_leaves_body_alone_if_stripping_still_invalid():
    body = "not json at all // still not json"
    assert _body_for_wire(body) == body


def test_body_for_wire_handles_empty_body():
    assert _body_for_wire("") == ""
    assert _body_for_wire(None) == ""


def test_send_disables_tls_verification(client, monkeypatch):
    # Every target this proxies to is an internal SIT/dev host over VPN,
    # almost always on a self-signed or internal-CA certificate — asserts
    # the fix for "CERTIFICATE_VERIFY_FAILED: self-signed certificate"
    # actually reaches the httpx client, without hitting real network or
    # needing a real certificate to test against.
    captured_kwargs = {}

    class FakeResponse:
        status_code = 200
        text = "{}"
        content = b"{}"
        headers = {}

    class FakeAsyncClient:
        def __init__(self, *args, **kwargs):
            captured_kwargs.update(kwargs)

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc_info):
            return False

        async def request(self, *args, **kwargs):
            return FakeResponse()

    monkeypatch.setattr(api_client_module.httpx, "AsyncClient", FakeAsyncClient)

    response = client.post(
        "/api-client/send",
        json={"method": "GET", "url": "https://internal-sit.example.com", "headers": [], "body": "", "collection_id": None},
    )
    assert response.status_code == 200
    assert captured_kwargs.get("verify") is False


def test_failed_request_error_names_the_reason_and_the_host():
    describe = api_client_module._describe_send_error
    url = "https://idexpro-dev.xl.co.id/api/x?key=1"

    # An empty message: say what that kind of failure usually means.
    connect = describe(httpx.ConnectError(""), url)
    assert connect.startswith("ConnectError: ") and "idexpro-dev.xl.co.id" in connect
    assert "VPN" in connect
    dropped = describe(httpx.ReadError(""), url)
    assert "closed the connection" in dropped and "idexpro-dev.xl.co.id" in dropped
    assert "30" in describe(httpx.ReadTimeout(""), url)

    # A message that is there stays, and the reason hiding in the cause is found.
    try:
        try:
            raise OSError("[Errno 11001] getaddrinfo failed")
        except OSError as inner:
            raise httpx.ConnectError("") from inner
    except httpx.ConnectError as caught:
        assert "getaddrinfo failed" in describe(caught, url)
    assert "boom" in describe(httpx.ConnectError("boom"), url)


def test_send_saves_a_readable_error_when_the_host_cannot_be_reached(client, monkeypatch):
    class FakeAsyncClient:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc_info):
            return False

        async def request(self, *args, **kwargs):
            raise httpx.ConnectError("")

    monkeypatch.setattr(api_client_module.httpx, "AsyncClient", FakeAsyncClient)
    body = client.post(
        "/api-client/send",
        json={"method": "GET", "url": "https://sit.example.com/x", "headers": [], "body": "", "collection_id": None},
    ).json()
    assert "sit.example.com" in body["error"] and "VPN" in body["error"]


def test_send_does_not_follow_redirects(client, monkeypatch):
    # Matches Postman/Insomnia/curl's own default: a 3xx response is shown
    # as-is (status + Location header), not silently swapped for whatever
    # page the redirect eventually lands on — the opposite of what testing
    # a redirecting endpoint (e.g. an OAuth /authorize call) needs to see.
    captured_kwargs = {}

    class FakeResponse:
        status_code = 302
        text = ""
        content = b""
        headers = {"Location": "https://client.example.org/cb?code=abc"}

    class FakeAsyncClient:
        def __init__(self, *args, **kwargs):
            captured_kwargs.update(kwargs)

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc_info):
            return False

        async def request(self, *args, **kwargs):
            return FakeResponse()

    monkeypatch.setattr(api_client_module.httpx, "AsyncClient", FakeAsyncClient)

    response = client.post(
        "/api-client/send",
        json={"method": "GET", "url": "https://internal-sit.example.com/authorize", "headers": [], "body": "", "collection_id": None},
    )
    assert response.status_code == 200
    assert captured_kwargs.get("follow_redirects") is False
    data = response.json()
    assert data["status"] == 302
    assert ["Location", "https://client.example.org/cb?code=abc"] in data["headers"]


def test_resolve_endpoint_strips_comments_from_curl_preview(client):
    body = '{\n  "attributes": [\n    "A",\n    // "B",\n    "C"\n  ]\n}'
    response = client.post(
        "/api-client/resolve",
        json={"method": "POST", "url": "https://example.com", "headers": [], "body": body, "collection_id": None},
    )
    assert response.status_code == 200
    curl = response.json()["curl"]
    assert "// " not in curl
    assert '"A"' in curl and '"C"' in curl and '"B"' not in curl


def test_app_version_global_renders_in_the_sidebar(client):
    page = client.get("/api-client").text
    assert APP_VERSION in page


def test_tree_rows_have_pin_buttons(client, db_session):
    collection = _make_collection(db_session, "Collection A")
    folder = _make_folder(db_session, collection, "Folder A")
    request_row = _make_request(db_session, collection, "Req A", folder=folder)

    page = client.get("/api-client").text
    assert f'data-ac-pin-bucket="folders" data-ac-pin-type="collection" data-ac-pin-id="{collection.id}"' in page
    assert f'data-ac-pin-bucket="folders" data-ac-pin-type="folder" data-ac-pin-id="{folder.id}"' in page
    assert f'data-ac-pin-bucket="requests" data-ac-pin-id="{request_row.id}"' in page


def test_api_client_js_defines_the_pin_state_module(client):
    resp = client.get("/static/js/api_client.js")
    assert resp.status_code == 200
    for name in ("PINS_KEY", "loadPins", "persistPins", "isFolderPinned", "isRequestPinned", "toggleFolderPin", "toggleRequestPin", "updatePinIconEl"):
        assert name in resp.text


def test_pinned_center_markup_present_but_hidden_with_no_pins(client):
    page = client.get("/api-client").text
    assert 'id="ac-pinned-center"' in page
    assert 'data-ac-pinned-list="folders"' in page
    assert 'data-ac-pinned-list="requests"' in page


def test_api_client_js_defines_render_pinned_center(client):
    resp = client.get("/static/js/api_client.js")
    assert "renderPinnedCenter" in resp.text


def test_collections_drawer_footer_shows_version(client):
    page = client.get("/api-client").text
    assert 'class="ac-drawer-footer"' in page
    assert "Pin a folder (header) or request (row)" in page
    assert APP_VERSION in page  # once already in the sidebar, once again here
    assert page.count(APP_VERSION) == 2


def test_api_client_js_defines_tree_collapse_persistence(client):
    resp = client.get("/static/js/api_client.js")
    assert resp.status_code == 200
    for name in ("TREE_EXPANDED_KEY", "loadExpandedNodes", "persistExpandedNodes", "treeNodeIdFor", "ac-tree-searching"):
        assert name in resp.text


def test_api_client_js_defines_pinned_folder_inline_expand(client):
    resp = client.get("/static/js/api_client.js")
    assert "childRequestsFor" in resp.text
    assert "pinnedFolderExpanded" in resp.text
    assert "ac-pinned-folder-children" in resp.text


def test_tab_bar_has_overflow_scroll_arrows(client):
    page = client.get("/api-client").text
    assert "data-ac-tabs-scroll-left" in page
    assert "data-ac-tabs-scroll-right" in page


def test_api_client_js_wires_up_tab_drag_reorder(client):
    resp = client.get("/static/js/api_client.js")
    assert "dragstart" in resp.text
    # Distinguish from the tree's own existing dragstart wiring by checking
    # for the tab-specific dragging-state variable name.
    assert "draggingTab" in resp.text


def test_tab_bar_row_holds_the_toolbar_and_close_all_button(client):
    page = client.get("/api-client").text
    assert "data-ac-close-all-tabs" in page
    # Consolidated into one row: Collections/cURL/image/layout-toggle now
    # live inside .ac-request-tabs-row, and the old separate title row
    # (.ac-panel-top, redundant with the active tab's own bold label) is
    # gone entirely rather than left with just the title in it.
    assert 'class="ac-panel-top"' not in page
    assert "data-ac-current-name" not in page
    assert 'data-modal-open="collections-drawer"' in page


def test_api_client_js_defines_close_all_tabs(client):
    resp = client.get("/static/js/api_client.js")
    assert "data-ac-close-all-tabs" in resp.text


def test_beautify_response_pretty_prints_xml_by_content_type():
    from app.routers.api_client import _beautify_response

    out = _beautify_response("<a><b x=\"1\">hi</b><c/></a>", "application/xml; charset=utf-8")
    assert out == '<a>\n  <b x="1">hi</b>\n  <c/>\n</a>'


def test_beautify_response_keeps_xml_declaration_and_drops_old_whitespace():
    from app.routers.api_client import _beautify_response

    raw = '<?xml version="1.0" encoding="UTF-8"?>\n<a>\n    <b>1</b>\n</a>'
    assert _beautify_response(raw, "") == '<?xml version="1.0" encoding="UTF-8"?>\n<a>\n  <b>1</b>\n</a>'


def test_beautify_response_leaves_invalid_xml_and_html_untouched():
    from app.routers.api_client import _beautify_response

    assert _beautify_response("<a><b></a>", "text/xml") == "<a><b></a>"
    assert _beautify_response("<html><body>x</body></html>", "text/html") == "<html><body>x</body></html>"


def test_beautify_response_still_pretty_prints_json():
    from app.routers.api_client import _beautify_response

    assert _beautify_response('{"a":1}', "application/json") == '{\n  "a": 1\n}'


def test_ctrl_enter_sends_the_active_request():
    from pathlib import Path
    src = (Path(__file__).resolve().parent.parent / "app/static/js/api_client.js").read_text(encoding="utf-8")
    assert 'event.key !== "Enter" || !(event.ctrlKey || event.metaKey)' in src
    assert "sendBtn.click()" in src
