"""Add-ons: third-party browser tools QA Toolbox hosts as sidebar pages.

PdfCraft (PDF Editor) and GridCraft (Spreadsheet), both by the ArtCraft
Team and dual-licensed MIT / Apache-2.0, ship a static WebAssembly web build with
every GitHub release. QA Toolbox doesn't keep those builds in git: the
launcher's Setup step (``python -m app.addons install``) or a tool page's
Install button downloads the pinned version, checks its SHA-256 against the
one recorded here, and unpacks it into ``app/addon_builds/<key>/``, which is
served at ``/tools/<key>/``. The tools run entirely in the browser: files
are opened and saved on the user's machine and never sent to the server.

Updating a tool means changing its version, URL and checksum below.
"""

import hashlib
import io
import mimetypes
import shutil
import sys
import tempfile
import urllib.request
import zipfile
from dataclasses import dataclass
from pathlib import Path, PurePosixPath

# Browsers only stream-compile WebAssembly served as application/wasm, and
# Windows' registry can map .js to something odd; Python's own defaults are
# right, but set them explicitly so the host's settings can't break the tools.
mimetypes.add_type("application/wasm", ".wasm")
mimetypes.add_type("text/javascript", ".js")

ADDONS_DIR = Path("app/addon_builds")
VERSION_FILE = ".version"
DOWNLOAD_TIMEOUT_SECONDS = 120


@dataclass(frozen=True)
class Addon:
    key: str          # folder name and /tools/<key>/ URL segment
    name: str         # the project's own name, shown as theirs
    page_title: str   # our sidebar label
    page_path: str    # our page
    version: str
    url: str
    sha256: str
    homepage: str
    summary: str      # one line, from the project's README
    download_mb: int  # roughly, for the Install button
    license: str = "MIT / Apache-2.0"


ADDONS: dict[str, Addon] = {
    addon.key: addon
    for addon in (
        Addon(
            key="pdfcraft", name="PdfCraft", page_title="PDF Editor", page_path="/pdf-editor", version="0.9.0",
            url="https://github.com/storytold/pdfcraft/releases/download/v0.9.0/pdfcraft-web-0.9.0.zip",
            sha256="eb465508b0623be27b07ef5145c0670c71ddd7791b4541721358b59c7e0a722e",
            homepage="https://github.com/storytold/pdfcraft",
            summary="Read, organize, combine, split and secure PDFs.", download_mb=14,
        ),
        Addon(
            key="gridcraft", name="GridCraft", page_title="Spreadsheet", page_path="/spreadsheet", version="0.8.0",
            url="https://github.com/storytold/gridcraft/releases/download/v0.8.0/gridcraft-web-0.8.0.zip",
            sha256="532966caa70bbd346bcd3c48a827d9d0118f83e50be7a0ca43fdb28bd48f1dd4",
            homepage="https://github.com/storytold/gridcraft",
            summary="Open, edit and save Excel spreadsheets, formulas included.", download_mb=7,
        ),
    )
}


class AddonError(Exception):
    """An add-on couldn't be installed; the message says why, for the user."""


def addon_dir(addon: Addon) -> Path:
    return ADDONS_DIR / addon.key


def installed_version(addon: Addon) -> str | None:
    folder = addon_dir(addon)
    if not (folder / "index.html").is_file():
        return None
    try:
        return (folder / VERSION_FILE).read_text(encoding="utf-8").strip() or "unknown"
    except OSError:
        return "unknown"


def is_installed(addon: Addon) -> bool:
    return installed_version(addon) is not None


def _download(url: str) -> bytes:
    with urllib.request.urlopen(url, timeout=DOWNLOAD_TIMEOUT_SECONDS) as response:  # noqa: S310 - pinned https URL
        return response.read()


def _safe_members(archive: zipfile.ZipFile) -> list[zipfile.ZipInfo]:
    members = archive.infolist()
    for member in members:
        path = PurePosixPath(member.filename)
        if path.is_absolute() or ".." in path.parts or ":" in member.filename:
            raise AddonError(f"The download contains an unsafe path ({member.filename}), so it wasn't installed.")
    return members


def install(addon: Addon, *, download=None) -> None:
    """Download, check and unpack `addon`, replacing any installed version.
    Nothing changes unless the whole build checks out and unpacks."""
    data = (download or _download)(addon.url)
    if hashlib.sha256(data).hexdigest() != addon.sha256:
        raise AddonError(f"The {addon.name} download didn't match its checksum, so it wasn't installed.")
    try:
        archive = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile as exc:
        raise AddonError(f"The {addon.name} download isn't a valid zip file.") from exc
    members = _safe_members(archive)

    ADDONS_DIR.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=ADDONS_DIR) as staging:
        unpacked = Path(staging) / "unpacked"
        archive.extractall(unpacked, members)
        # The release zip holds one folder (e.g. pdfcraft-web-0.9.0/) with the site in it.
        roots = [p for p in unpacked.iterdir() if p.is_dir()]
        site = roots[0] if len(roots) == 1 and not (unpacked / "index.html").exists() else unpacked
        if not (site / "index.html").is_file():
            raise AddonError(f"The {addon.name} download has no index.html, so it wasn't installed.")
        (site / VERSION_FILE).write_text(addon.version, encoding="utf-8")
        target = addon_dir(addon)
        if target.exists():
            shutil.rmtree(target)
        shutil.move(str(site), str(target))


def ensure_installed(addon: Addon, download=None) -> bool:
    """Install `addon` unless this exact version already is. True if it installed."""
    if installed_version(addon) == addon.version:
        return False
    install(addon, download=download)
    return True


def main(argv: list[str]) -> int:
    """``python -m app.addons install``: install every add-on not yet at its
    pinned version (the launcher's Setup step runs this). Exit code 1 if any
    couldn't be installed; the others are still installed."""
    if argv[:1] != ["install"]:
        print("usage: python -m app.addons install")
        return 2
    failed = 0
    for addon in ADDONS.values():
        try:
            changed = ensure_installed(addon)
            print(f"{addon.name} {addon.version}: {'installed' if changed else 'already installed'}")
        except (AddonError, OSError) as exc:
            failed += 1
            print(f"{addon.name} {addon.version}: not installed ({exc})")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
