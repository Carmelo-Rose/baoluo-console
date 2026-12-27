"""Identify the Console application sources without including settings or data."""
from hashlib import sha256
from pathlib import Path


def console_digest(app: Path) -> str:
    digest = sha256()
    sources = sorted(
        path for path in app.rglob("*")
        if path.is_file() and path.suffix in {".py", ".mjs"} and "__pycache__" not in path.parts
    )
    if not sources or not (app / "main.py").is_file():
        raise ValueError("missing Console sources")
    for path in sources:
        digest.update(path.relative_to(app).as_posix().encode("utf-8") + b"\0")
        digest.update(sha256(path.read_bytes().replace(b"\r\n", b"\n")).digest())
    return digest.hexdigest()
