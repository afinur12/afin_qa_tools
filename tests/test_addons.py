"""Add-ons: PdfCraft (PDF Editor) and GridCraft (Spreadsheet) web builds that
QA Toolbox downloads, checks and serves as sidebar pages. No network here:
downloads are replaced by an in-memory zip."""

import dataclasses
import hashlib
import io
import zipfile
from urllib.parse import unquote

import pytest

import app.addons as addons


def _zip(files: dict[str, bytes]) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        for name, data in files.items():
            archive.writestr(name, data)
    return buffer.getvalue()


WEB_BUILD = _zip({
    "pdfcraft-web-0.9.0/index.html": b"<!doctype html><title>PdfCraft</title>",
    "pdfcraft-web-0.9.0/pdfcraft-web-abc_bg.wasm": b"\0asm fake",
    "pdfcraft-web-0.9.0/pdfcraft-web-abc.js": b"export default 1;",
    "pdfcraft-web-0.9.0/LICENSE-MIT": b"MIT",
})


@pytest.fixture()
def addons_dir(tmp_path, monkeypatch):
    """Add-ons unpack into a temp folder, and the pinned PdfCraft checksum is
    the one of the fake build above."""
    monkeypatch.setattr(addons, "ADDONS_DIR", tmp_path / "addons")
    fake = dataclasses.replace(addons.ADDONS["pdfcraft"], sha256=hashlib.sha256(WEB_BUILD).hexdigest())
    monkeypatch.setitem(addons.ADDONS, "pdfcraft", fake)
    return tmp_path / "addons"


def test_install_unpacks_the_checked_build(addons_dir):
    addon = addons.ADDONS["pdfcraft"]
    addons.install(addon, download=lambda url: WEB_BUILD)
    folder = addons_dir / "pdfcraft"
    assert (folder / "index.html").read_bytes().startswith(b"<!doctype html>")
    assert (folder / "LICENSE-MIT").exists()
    assert addons.installed_version(addon) == addon.version
    assert addons.is_installed(addon)


def test_a_download_that_fails_its_checksum_installs_nothing(addons_dir):
    addon = addons.ADDONS["pdfcraft"]
    with pytest.raises(addons.AddonError, match="checksum"):
        addons.install(addon, download=lambda url: WEB_BUILD + b"tampered")
    assert not addons.is_installed(addon)


def test_a_zip_reaching_outside_its_folder_is_refused(addons_dir, tmp_path):
    addon = addons.ADDONS["pdfcraft"]
    evil = _zip({"pdfcraft-web-0.9.0/index.html": b"x", "../escaped.txt": b"x"})
    addon = dataclasses.replace(addon, sha256=hashlib.sha256(evil).hexdigest())
    with pytest.raises(addons.AddonError):
        addons.install(addon, download=lambda url: evil)
    assert not (tmp_path / "escaped.txt").exists() and not (addons_dir / "escaped.txt").exists()
    assert not addons.is_installed(addon)


def test_ensure_installed_skips_the_download_when_this_version_is_there(addons_dir):
    addon = addons.ADDONS["pdfcraft"]
    assert addons.ensure_installed(addon, download=lambda url: WEB_BUILD) is True
    def no_download(url):
        raise AssertionError("should not download again")
    assert addons.ensure_installed(addon, download=no_download) is False


def test_the_command_line_installs_every_addon(addons_dir, monkeypatch, capsys):
    seen = []
    monkeypatch.setattr(addons, "ensure_installed", lambda addon, download=None: seen.append(addon.key) or True)
    assert addons.main(["install"]) == 0
    assert seen == ["pdfcraft", "gridcraft"]


def test_wasm_and_js_get_the_types_browsers_need():
    import mimetypes

    assert mimetypes.guess_type("x.wasm")[0] == "application/wasm"
    assert mimetypes.guess_type("x.js")[0] == "text/javascript"


# ── pages ────────────────────────────────────────────────────────────────────

def _install(addons_dir):
    addons.install(addons.ADDONS["pdfcraft"], download=lambda url: WEB_BUILD)


def test_pdf_editor_page_offers_install_until_installed(client, addons_dir):
    page = client.get("/pdf-editor").text
    assert 'action="/addons/pdfcraft/install"' in page
    assert "<iframe" not in page


def test_pdf_editor_page_shows_the_editor_with_its_credits(client, addons_dir):
    _install(addons_dir)
    page = client.get("/pdf-editor").text
    assert '<iframe class="addon-frame" src="/tools/pdfcraft/"' in page
    assert "PdfCraft 0.9.0" in page and "MIT / Apache-2.0" in page
    assert 'href="https://github.com/storytold/pdfcraft"' in page


def test_pdf_editor_opens_a_file_from_this_app_only(client, addons_dir):
    _install(addons_dir)
    page = client.get("/pdf-editor", params={"file": "/knowledge/blocks/3/download"}).text
    src = page.split('<iframe class="addon-frame" src="')[1].split('"')[0]
    assert unquote(src) == "/tools/pdfcraft/?file=/knowledge/blocks/3/download"
    for outside in ("https://example.com/x.pdf", "//example.com/x.pdf", "javascript:alert(1)"):
        page = client.get("/pdf-editor", params={"file": outside}).text
        assert '<iframe class="addon-frame" src="/tools/pdfcraft/"' in page, outside


def test_the_web_build_is_served_once_installed(client, addons_dir):
    assert client.get("/tools/pdfcraft/").status_code == 404
    _install(addons_dir)
    index = client.get("/tools/pdfcraft/")
    assert index.status_code == 200 and "<title>PdfCraft</title>" in index.text
    wasm = client.get("/tools/pdfcraft/pdfcraft-web-abc_bg.wasm")
    assert wasm.status_code == 200 and wasm.headers["content-type"] == "application/wasm"


def test_spreadsheet_page_offers_its_install(client, addons_dir):
    page = client.get("/spreadsheet").text
    assert 'action="/addons/gridcraft/install"' in page and "GridCraft" in page


def test_install_button_installs_and_says_so(client, addons_dir, monkeypatch):
    monkeypatch.setattr(addons, "_download", lambda url: WEB_BUILD)
    response = client.post("/addons/pdfcraft/install", follow_redirects=False)
    assert response.status_code == 303 and response.headers["location"] == "/pdf-editor"
    assert unquote(response.cookies.get("flash", "")) == "PdfCraft 0.9.0 installed."
    assert addons.is_installed(addons.ADDONS["pdfcraft"])


def test_install_button_explains_a_failed_download(client, addons_dir, monkeypatch):
    def offline(url):
        raise OSError("no internet")
    monkeypatch.setattr(addons, "_download", offline)
    response = client.post("/addons/pdfcraft/install", follow_redirects=False)
    assert response.headers["location"] == "/pdf-editor"
    assert response.cookies.get("flash_type") == "danger"
    assert "Couldn't download PdfCraft" in unquote(response.cookies.get("flash", ""))
    assert client.post("/addons/nope/install").status_code == 404


def test_sidebar_links_to_both_tools(client, addons_dir):
    page = client.get("/pdf-editor").text
    assert 'href="/pdf-editor"' in page and 'href="/spreadsheet"' in page
    assert 'class="nav-link active" href="/pdf-editor"' in page


def test_knowledge_pdf_files_open_in_the_pdf_editor(client, db_session):
    from app.models import KnowledgeBlock, KnowledgeBlockKind, KnowledgeBoard, KnowledgePage, KnowledgeSection

    section = KnowledgeSection(name="S")
    db_session.add(section)
    db_session.flush()
    page = KnowledgePage(section_id=section.id, title="P")
    db_session.add(page)
    db_session.flush()
    board = KnowledgeBoard(page_id=page.id)
    db_session.add(board)
    db_session.flush()
    pdf = KnowledgeBlock(board_id=board.id, kind=KnowledgeBlockKind.FILE, file_name="Report.PDF",
                         file_path="knowledge/x.pdf", file_size=10, content_type="application/pdf")
    txt = KnowledgeBlock(board_id=board.id, kind=KnowledgeBlockKind.FILE, position=1, file_name="notes.txt",
                         file_path="knowledge/y.txt", file_size=10, content_type="text/plain")
    db_session.add_all([pdf, txt])
    db_session.commit()

    html = client.get(f"/knowledge/pages/{page.id}").text
    # The file's name ends the URL: PdfCraft names the open document after it.
    assert f'href="/pdf-editor?file=/knowledge/blocks/{pdf.id}/download/Report.PDF"' in html
    assert f"/pdf-editor?file=/knowledge/blocks/{txt.id}/download" not in html


def test_a_knowledge_file_downloads_under_any_trailing_name(client, db_session, tmp_path, monkeypatch):
    import app.routers.screenshots as screenshots
    from app.models import KnowledgeBlock, KnowledgeBlockKind, KnowledgeBoard, KnowledgePage, KnowledgeSection

    monkeypatch.setattr(screenshots, "UPLOADS_DIR", tmp_path)
    (tmp_path / "knowledge").mkdir()
    (tmp_path / "knowledge" / "x.pdf").write_bytes(b"%PDF-1.7 fake")
    section = KnowledgeSection(name="S")
    db_session.add(section)
    db_session.flush()
    page = KnowledgePage(section_id=section.id, title="P")
    db_session.add(page)
    db_session.flush()
    board = KnowledgeBoard(page_id=page.id)
    db_session.add(board)
    db_session.flush()
    block = KnowledgeBlock(board_id=board.id, kind=KnowledgeBlockKind.FILE, file_name="My Report.pdf",
                           file_path="knowledge/x.pdf", file_size=13, content_type="application/pdf")
    db_session.add(block)
    db_session.commit()

    response = client.get(f"/knowledge/blocks/{block.id}/download/My%20Report.pdf")
    assert response.status_code == 200 and response.content == b"%PDF-1.7 fake"
    html = client.get(f"/knowledge/pages/{page.id}").text
    assert f'href="/pdf-editor?file=/knowledge/blocks/{block.id}/download/My%20Report.pdf"' in html


def test_installing_from_a_knowledge_pdf_comes_back_to_that_pdf(client, addons_dir, monkeypatch):
    monkeypatch.setattr(addons, "_download", lambda url: WEB_BUILD)
    response = client.post("/addons/pdfcraft/install", data={"file": "/knowledge/blocks/3/download"},
                           follow_redirects=False)
    assert response.headers["location"] == "/pdf-editor?file=/knowledge/blocks/3/download"
    response = client.post("/addons/pdfcraft/install", data={"file": "https://example.com/x.pdf"},
                           follow_redirects=False)
    assert response.headers["location"] == "/pdf-editor"
