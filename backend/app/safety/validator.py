"""Validate proposed edits against a temporary in-memory copy before Apply."""
from __future__ import annotations

import ast
import re
from pathlib import Path

from ..server_paths import safe_relative_path


def _relative_imports(path: str, content: str, project_files: dict[str, str] | None = None) -> list[str]:
    imports = []
    if path.endswith(".py"):
        try:
            tree = ast.parse(content)
        except SyntaxError:
            return imports
        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
                module = node.module.replace(".", "/")
                if any(candidate in (module, module + ".py", module + "/__init__.py") for candidate in (project_files or {})):
                    imports.append(module)
            elif isinstance(node, ast.Import):
                for alias in node.names:
                    module = alias.name.replace(".", "/")
                    if any(candidate in (module, module + ".py", module + "/__init__.py") for candidate in (project_files or {})):
                        imports.append(module)
        return imports
    for module in re.findall(r"(?:from\s+|import\s*)['\"]([^'\"]+)['\"]|require\(['\"]([^'\"]+)['\"]\)", content):
        value = next((x for x in module if x), "")
        if value.startswith("."):
            imports.append((Path(path).parent / value).as_posix())
    return imports


def _resolves(module: str, files: dict[str, str]) -> bool:
    base = Path(module)
    candidates = [base.as_posix(), (base.parent / (base.name + ".js")).as_posix(),
                  (base.parent / (base.name + ".mjs")).as_posix(),
                  (base.parent / (base.name + ".py")).as_posix(),
                  (base.parent / (base.name + ".ts")).as_posix(),
                  (base.parent / (base.name + ".tsx")).as_posix(),
                  (base / "index.js").as_posix(), (base / "__init__.py").as_posix()]
    return any(candidate in files for candidate in candidates)


def validate_plan(files: dict[str, str], changes: list[dict]) -> tuple[list[str], list[str]]:
    errors = []
    checks = []
    if not changes:
        return ["The plan contains no changes."], checks
    if len(changes) > 20:
        return ["A single plan may change at most 20 files."], checks
    seen = set()
    updated = dict(files)
    for change in changes:
        try:
            name = safe_relative_path(change.get("path", ""))
        except ValueError as exc:
            errors.append(str(exc)); continue
        if name in seen:
            errors.append(f"The plan mentions {name} more than once."); continue
        seen.add(name)
        action = change.get("action")
        before = files.get(name)
        content = change.get("new_content")
        if action == "create":
            if before is not None: errors.append(f"Cannot create {name}: it already exists.")
            if not isinstance(content, str): errors.append(f"Created file {name} needs complete text content.")
            else: updated[name] = content
        elif action == "modify":
            if before is None: errors.append(f"Cannot modify {name}: it does not exist.")
            if not isinstance(content, str): errors.append(f"Modified file {name} needs complete text content.")
            else: updated[name] = content
        elif action == "delete":
            if before is None: errors.append(f"Cannot delete {name}: it does not exist.")
            updated.pop(name, None)
        else:
            errors.append(f"Unsupported action for {name}.")
        if isinstance(content, str) and len(content.encode("utf-8")) > 200_000:
            errors.append(f"Proposed file {name} exceeds 200 KB.")
    if errors:
        return errors, checks

    python_count = 0
    for name, content in updated.items():
        if name.endswith(".py") and name in seen:
            python_count += 1
            try: ast.parse(content, filename=name)
            except SyntaxError as exc: errors.append(f"Python syntax error in {name}, line {exc.lineno}: {exc.msg}")
    if python_count:
        if errors: return errors, checks
        checks.append(f"Python syntax passed ({python_count} changed file{'s' if python_count != 1 else ''}).")

    new_imports = []
    for name in seen:
        if name not in updated: continue
        before_imports = set(_relative_imports(name, files.get(name, ""), files))
        for module in _relative_imports(name, updated[name], updated):
            if module not in before_imports and not _resolves(module, updated):
                new_imports.append(f"{name} imports unresolved local module '{module}'.")
    if new_imports:
        errors.extend(new_imports)
    else:
        checks.append("New local import paths resolved for the changed files.")
    return errors, checks
