import re
from pathlib import Path

from app.palettes import DEFAULT_ID, PALETTES, css_block

ROOT = Path(__file__).resolve().parent.parent
STYLE = (ROOT / "app/static/css/style.css").read_text(encoding="utf-8").replace("\r\n", "\n")


def test_ids_are_unique_and_default_exists():
    ids = [p.id for p in PALETTES]
    assert len(ids) == len(set(ids)) and DEFAULT_ID in ids


def test_stylesheet_has_exactly_one_block_per_non_default_palette():
    found = re.findall(r':root\[data-theme="dark"\]\[data-palette="([^"]+)"\]', STYLE)
    assert sorted(found) == sorted(p.id for p in PALETTES if p.id != DEFAULT_ID)


def test_stylesheet_blocks_match_the_table():
    for p in PALETTES:
        if p.id != DEFAULT_ID:
            assert css_block(p) in STYLE, f"{p.id}: run `python -m app.palettes`"


def test_default_palette_matches_the_original_dark_theme():
    graphite = next(p for p in PALETTES if p.id == DEFAULT_ID)
    dark = STYLE.split(':root[data-theme="dark"] {', 1)[1].split("}", 1)[0]
    for token, value in (("--bg", graphite.bg), ("--surface", graphite.surface), ("--line", graphite.line), ("--ink", graphite.ink)):
        assert f"{token}:" in dark and value in dark


def test_picker_is_on_every_page_and_lists_all_palettes(client):
    html = client.get("/").text
    assert "data-palette-picker" in html and "js/palette.js" in html
    assert html.count('data-palette="') >= len(PALETTES)
    for p in PALETTES:
        assert f'data-palette="{p.id}"' in html
    assert "qa-toolbox:palette" in html
