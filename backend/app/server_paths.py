"""Path validation shared by project storage and planning."""
from pathlib import PurePosixPath


def safe_relative_path(raw: str) -> str:
    if not isinstance(raw, str) or not raw.strip():
        raise ValueError("Project path must be a non-empty relative path.")
    path = PurePosixPath(raw.replace("\\", "/"))
    if path.is_absolute() or ".." in path.parts or path.parts[0] in {"", "."}:
        raise ValueError("Unsafe project path")
    return path.as_posix()
