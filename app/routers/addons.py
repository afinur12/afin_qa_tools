"""PDF Editor and Spreadsheet: pages that host the PdfCraft and GridCraft web
builds (see app/addons.py) in a frame beside the sidebar, the static files
behind them, and the Install button for when a build isn't there yet."""

from urllib.parse import quote

from fastapi import APIRouter, Form, HTTPException, Request
from fastapi.staticfiles import StaticFiles

from app import addons
from app.flash import redirect_with_flash
from app.templating import templates

router = APIRouter()


class AddonFiles(StaticFiles):
    """Serves an add-on's web build from its install folder, looked up per
    request: a build installed while the app runs is served straight away,
    and one that isn't installed is a plain 404."""

    def __init__(self, key: str):
        super().__init__(html=True, check_dir=False)
        self.key = key

    def lookup_path(self, path: str):
        self.all_directories = [addons.addon_dir(addons.ADDONS[self.key])]
        return super().lookup_path(path)


def _app_path(value: str) -> str:
    """`value` if it is a path on this app (e.g. /knowledge/blocks/3/download),
    else "": the editor fetches it, so it must never point anywhere else."""
    if value.startswith("/") and not value.startswith("//") and "\\" not in value:
        return value
    return ""


def _tool_page(request: Request, key: str, file: str = ""):
    addon = addons.ADDONS[key]
    src = f"/tools/{addon.key}/"
    if file:
        src += "?file=" + quote(file, safe="")
    return templates.TemplateResponse(request, "addons/tool.html", {
        "addon": addon, "installed_version": addons.installed_version(addon), "src": src, "file": file,
    })


@router.get("/pdf-editor")
def pdf_editor(request: Request, file: str = ""):
    return _tool_page(request, "pdfcraft", _app_path(file))


@router.get("/spreadsheet")
def spreadsheet(request: Request):
    return _tool_page(request, "gridcraft")


@router.post("/addons/{key}/install")
def install_addon(key: str, file: str = Form("")):
    addon = addons.ADDONS.get(key)
    if addon is None:
        raise HTTPException(status_code=404)
    file = _app_path(file)
    page = addon.page_path + ("?file=" + quote(file, safe="/") if file else "")
    try:
        addons.install(addon)
    except addons.AddonError as exc:
        return redirect_with_flash(page, str(exc), "danger")
    except OSError as exc:
        reason = getattr(exc, "reason", None) or exc
        return redirect_with_flash(
            page, f"Couldn't download {addon.name} ({reason}). Check the internet connection, then try again.", "danger")
    return redirect_with_flash(page, f"{addon.name} {addon.version} installed.")
