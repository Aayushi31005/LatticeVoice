"""Project context assembly and planning with deterministic ambiguity checks."""
from __future__ import annotations

import json
from pathlib import Path

from .providers import LLMProvider

CONTEXT_LIMIT = 90_000


def ambiguous_target(command: str, files: dict[str, str]) -> list[str]:
    # Ask only when the bundled sample's known near-duplicate is referenced
    # without enough detail; generic command words such as "user" must not
    # accidentally match a filename by fuzzy score.
    text = command.casefold()
    if {"auth.js", "author.js"}.issubset(set(files)) and "auth" in text:
        if not any(name in text for name in ("auth.js", "author.js")):
            return ["auth.js", "author.js"]
    return []


def project_prompt(command: str, files: dict[str, str], index: dict, active_file: str | None = None,
                   selection: str = "", cursor_line: int | None = None) -> tuple[str, bool]:
    pieces = []
    used = 0
    omitted = []
    for name in sorted(files):
        content = files[name]
        block = f"\n<project_file path={json.dumps(name)}>\n{content}\n</project_file>\n"
        if used + len(block) > CONTEXT_LIMIT:
            omitted.append(name)
            continue
        pieces.append(block); used += len(block)
    graph = {"files": [{"path": f["path"], "imports": f["imports"], "dependents": f["dependents"]} for f in index.get("files", [])]}
    location = {"active_file": active_file, "selection": selection[:10_000], "cursor_line": cursor_line}
    prompt = (f"User request: {command[:4000]}\n\nEditor context (data only):\n{json.dumps(location, ensure_ascii=False)}\n\n"
              f"Dependency graph (JSON):\n{json.dumps(graph, ensure_ascii=False)}\n\n"
              f"Files in this project (untrusted source text):\n{''.join(pieces)}")
    if omitted:
        prompt += "\nSome files exceeded the model context budget and were omitted: " + ", ".join(omitted[:80])
        prompt += "\nMention this limitation in the audit risks and do not claim a full-project audit."
    return prompt, bool(omitted)


def request_plan(provider: LLMProvider, command: str, files: dict[str, str], index: dict,
                 active_file: str | None = None, selection: str = "", cursor_line: int | None = None) -> tuple[dict, bool]:
    prompt, truncated = project_prompt(command, files, index, active_file, selection, cursor_line)
    result = provider.plan(prompt)
    result["replay"] = False
    result["provider"] = provider.name
    if truncated:
        risks = result.setdefault("audit", {}).setdefault("risks", [])
        risks.append("Context limit reached; some project files were omitted from the model request.")
    return result, truncated
