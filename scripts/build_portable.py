"""Build the portable QA Toolbox (no installer, no pip, no admin rights).

    python scripts/build_portable.py            # full package + update package
    python scripts/build_portable.py --update   # code-only update package

Run it with the project's own Python (the .venv one). Output goes to dist/:

    dist/QA-Toolbox-portable/        the folder to copy to another laptop
    dist/QA-Toolbox-portable.zip     the same, zipped
    dist/QA-Toolbox-update.zip       app code only - unzip over an existing copy

Layout of the portable folder:

    runtime/python/    embeddable Python (python.org) - from the official zip
    runtime/site-packages/   every dependency, pre-installed
    app/               the application code (what an update replaces)
    scripts/           toolbox_cli.py (backup / restore / reset)
    qa_toolbox.db      created on first start; never touched by an update
    app/uploads/       screenshots and exports; never touched by an update
    Start QA Toolbox.bat

Rebuild the full package only when requirements.txt changes. For a normal
feature, ship QA-Toolbox-update.zip.
"""
import argparse
import os
import shutil
import subprocess
import sys
import urllib.request
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DIST = os.path.join(ROOT, "dist")
CACHE = os.path.join(ROOT, "build", "portable-cache")
PKG = os.path.join(DIST, "QA-Toolbox-portable")

# Packages that are only needed to develop, not to run.
DEV_ONLY = {"pytest"}

# Never shipped: other people's data, caches, dev leftovers.
SKIP_DIRS = {"__pycache__", "uploads"}


def py_version():
    return "%d.%d.%d" % sys.version_info[:3]


def embed_zip():
    """Download (once) the embeddable Python matching this interpreter."""
    os.makedirs(CACHE, exist_ok=True)
    name = f"python-{py_version()}-embed-amd64.zip"
    path = os.path.join(CACHE, name)
    if not os.path.exists(path):
        url = f"https://www.python.org/ftp/python/{py_version()}/{name}"
        print(f"Downloading {url}")
        urllib.request.urlretrieve(url, path)
    return path


def runtime_requirements():
    out = os.path.join(CACHE, "requirements-runtime.txt")
    with open(os.path.join(ROOT, "requirements.txt"), encoding="utf-8") as f:
        lines = [l for l in f.read().splitlines()
                 if l.strip() and l.split(">")[0].split("=")[0].strip().lower() not in DEV_ONLY]
    with open(out, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    return out


def copy_app(dest_app, with_addons):
    """Copy app/ without caches or user data (uploads keep only .gitkeep files)."""
    src = os.path.join(ROOT, "app")
    for folder, dirs, files in os.walk(src):
        rel = os.path.relpath(folder, src)
        top = rel.split(os.sep)[0]
        dirs[:] = [d for d in dirs if d != "__pycache__"]
        if top == "addon_builds" and not with_addons:
            dirs[:] = []
            continue
        for name in files:
            if name.endswith(".pyc"):
                continue
            if top == "uploads" and name != ".gitkeep":
                continue
            target = os.path.join(dest_app, rel, name) if rel != "." else os.path.join(dest_app, name)
            os.makedirs(os.path.dirname(target), exist_ok=True)
            shutil.copy2(os.path.join(folder, name), target)


START_BAT = r"""@echo off
setlocal
cd /d "%~dp0"
title QA Toolbox
set HOST=127.0.0.1
set PORT=8000

REM Already running? Just open it.
netstat -ano | findstr /R /C:"%HOST%:%PORT% .*LISTENING" >nul
if not errorlevel 1 (
    start "" http://%HOST%:%PORT%
    exit /b
)

echo QA Toolbox is starting at http://%HOST%:%PORT%
echo Close this window to stop it.
start "" /b cmd /c "timeout /t 3 /nobreak >nul & start http://%HOST%:%PORT%"
"runtime\python\python.exe" -m uvicorn app.main:app --host %HOST% --port %PORT%
pause
"""

DATA_BAT = r"""@echo off
setlocal
cd /d "%~dp0"
echo   1. Backup data (database + images)
echo   2. Restore a backup
echo   3. Exit
set /p C=Choose 1-3:
if "%C%"=="1" "runtime\python\python.exe" scripts\toolbox_cli.py backup
if "%C%"=="2" (
    set /p ZIP=Full path to the backup .zip:
    set /p OK=Type YES to overwrite current data:
    if /i "%OK%"=="YES" "runtime\python\python.exe" scripts\toolbox_cli.py restore "%ZIP:"=%"
)
pause
"""

README = """QA Toolbox - portable
=====================

Start:    double-click "Start QA Toolbox.bat" (opens http://127.0.0.1:8000).
Stop:     close the black window.
Backup:   "Backup or Restore Data.bat". Backups are saved in the backups folder.

Nothing is installed: no Python, no pip, no admin rights. Your data lives in
this folder (qa_toolbox.db and app\\uploads), so copying the whole folder
copies everything.

Updating to a newer version
---------------------------
Close the app, then unzip QA-Toolbox-update.zip over this folder and say yes
to "replace". Your database and screenshots are not in that zip, so they stay.
Start the app again; it upgrades the database by itself.
"""


def build_full():
    if os.path.isdir(PKG):
        shutil.rmtree(PKG)
    os.makedirs(PKG)

    py_dir = os.path.join(PKG, "runtime", "python")
    with zipfile.ZipFile(embed_zip()) as z:
        z.extractall(py_dir)
    # Embeddable Python ignores PYTHONPATH and the working directory; its
    # ._pth file is the only place sys.path is set. Paths are relative to it.
    for name in os.listdir(py_dir):
        if name.endswith("._pth"):
            stem = name[: -len("._pth")]
            with open(os.path.join(py_dir, name), "w") as f:
                f.write(f"{stem}.zip\n.\n..\\site-packages\n..\\..\nimport site\n")

    site = os.path.join(PKG, "runtime", "site-packages")
    print("Installing dependencies into runtime/site-packages ...")
    subprocess.check_call([
        sys.executable, "-m", "pip", "install", "--no-warn-script-location", "--disable-pip-version-check",
        "--target", site, "-r", runtime_requirements(),
    ])
    for folder, dirs, _ in os.walk(site):
        for d in [d for d in dirs if d == "__pycache__"]:
            shutil.rmtree(os.path.join(folder, d))
            dirs.remove(d)

    copy_app(os.path.join(PKG, "app"), with_addons=True)
    os.makedirs(os.path.join(PKG, "scripts"))
    shutil.copy2(os.path.join(ROOT, "scripts", "toolbox_cli.py"), os.path.join(PKG, "scripts"))
    shutil.copy2(os.path.join(ROOT, "requirements.txt"), PKG)
    for name, text in (("Start QA Toolbox.bat", START_BAT), ("Backup or Restore Data.bat", DATA_BAT),
                       ("README.txt", README)):
        with open(os.path.join(PKG, name), "w", newline="\r\n", encoding="utf-8") as f:
            f.write(text)

    print("Zipping full package ...")
    zip_tree(PKG, os.path.join(DIST, "QA-Toolbox-portable.zip"), "QA-Toolbox")


def zip_tree(src, zip_path, prefix):
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as z:
        for folder, _, files in os.walk(src):
            for name in files:
                full = os.path.join(folder, name)
                z.write(full, os.path.join(prefix, os.path.relpath(full, src)))


def build_update():
    """Code only: no runtime, no user data, no downloaded add-ons."""
    os.makedirs(DIST, exist_ok=True)
    stage = os.path.join(CACHE, "update-stage")
    if os.path.isdir(stage):
        shutil.rmtree(stage)
    copy_app(os.path.join(stage, "app"), with_addons=False)
    os.makedirs(os.path.join(stage, "scripts"))
    shutil.copy2(os.path.join(ROOT, "scripts", "toolbox_cli.py"), os.path.join(stage, "scripts"))
    shutil.copy2(os.path.join(ROOT, "requirements.txt"), stage)
    # An update must never overwrite user data - fail the build if one slipped in.
    for folder, _, files in os.walk(stage):
        for name in files:
            rel = os.path.relpath(os.path.join(folder, name), stage).replace(os.sep, "/")
            assert not (rel.startswith("app/uploads/") and name != ".gitkeep"), rel
            assert not rel.endswith(".db"), rel
    out = os.path.join(DIST, "QA-Toolbox-update.zip")
    zip_tree(stage, out, "")
    print(f"Update package: {out} ({os.path.getsize(out) / 1e6:.1f} MB)")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--update", action="store_true", help="only build the code-only update zip")
    args = parser.parse_args()
    if not args.update:
        build_full()
    build_update()
    print("Done.")


if __name__ == "__main__":
    main()
