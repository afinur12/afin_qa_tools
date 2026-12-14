"""JSON and TOON, side by side.

TOON (Token-Oriented Object Notation) carries exactly the data JSON does
but in fewer tokens, which is the point of exporting it: a file that goes
into an LLM prompt costs less. Every export in the app can be downloaded
either way (`?format=toon`, or a `format=toon` form field) and every import
reads either, whatever the file is called.
"""

import json

from fastapi import Response
from toon_format import ToonDecodeError, decode, encode

FORMATS = {
    "json": {"media_type": "application/json", "suffix": ".json"},
    "toon": {"media_type": "text/plain; charset=utf-8", "suffix": ".toon"},
}


class StructuredDataError(ValueError):
    """A file that is neither valid JSON nor valid TOON."""


def normalize_format(value) -> str:
    """"toon" or "json"; anything else (or nothing) is JSON."""
    value = str(value or "").strip().lower()
    return value if value in FORMATS else "json"


def dumps(data, fmt: str = "json") -> str:
    if normalize_format(fmt) == "toon":
        return encode(data)
    return json.dumps(data, indent=2)


def loads(raw):
    """Parse an uploaded file's bytes (or text) as JSON, else as TOON."""
    text = raw.decode("utf-8-sig") if isinstance(raw, (bytes, bytearray)) else str(raw).lstrip("﻿")
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        pass
    not_valid = StructuredDataError("That file isn't valid JSON or TOON.")
    # TOON is lenient (plain text decodes to a string), so be strict about
    # what counts: something JSON-shaped that failed to parse is broken JSON,
    # not TOON, and the result must be an object or a list.
    if not text.strip() or "\x00" in text or text.lstrip().startswith("{"):
        raise not_valid
    try:
        data = decode(text)
    except (ToonDecodeError, ValueError, TypeError) as exc:
        raise not_valid from exc
    if not isinstance(data, (dict, list)):
        raise not_valid
    return data


def swap_extension(filename: str, fmt: str) -> str:
    """`BM-1.json` -> `BM-1.toon` for TOON; unchanged for JSON."""
    suffix = FORMATS[normalize_format(fmt)]["suffix"]
    if filename.endswith(".json"):
        return filename[: -len(".json")] + suffix
    return filename


def structured_response(data, filename: str, fmt, content_disposition) -> Response:
    """A download of `data` as JSON or TOON. `filename` is given with its
    .json ending and swapped for TOON; `content_disposition` builds the
    header value from the final name (each router has its own helper)."""
    fmt = normalize_format(fmt)
    return Response(
        dumps(data, fmt), media_type=FORMATS[fmt]["media_type"],
        headers={"Content-Disposition": content_disposition(swap_extension(filename, fmt))},
    )
