"""Small, dependency-free HTTP server for the LatticeVoice prototype."""
from __future__ import annotations

import json
import os
import re
import threading
import time
import uuid
import zipfile
from collections import defaultdict, deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
from pathlib import Path
from urllib.parse import parse_qs, urlparse
from .server_paths import safe_relative_path
from .planning.planner import ambiguous_target, request_plan
from .planning.providers import ProviderError, active_provider, fallback_provider
from .safety.validator import validate_plan
from .voice.stt import transcribe

ROOT = Path(__file__).resolve().parents[2]
SAMPLE = ROOT / "sample-project"
WEB = ROOT / "frontend"


def load_local_environment() -> None:
    """Load simple KEY=value entries for the dependency-free local launcher."""
    env_path = ROOT / ".env"
    try:
        lines = env_path.read_text("utf-8").splitlines()
    except OSError:
        return
    for line in lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or "=" not in stripped:
            continue
        key, value = stripped.split("=", 1)
        key, value = key.strip(), value.strip().strip("\"'")
        if key:
            os.environ.setdefault(key, value)


load_local_environment()

MAX_BODY = 2 * 1024 * 1024
SESSION_TTL = 4 * 60 * 60
MAX_SESSIONS = 100
SKIP_DIRS = {".git", "node_modules", ".venv", "venv", "dist", "build", "__pycache__"}
sessions: dict[str, dict] = {}
lock = threading.RLock()
request_windows: dict[str, deque[float]] = defaultdict(deque)


def read_sample() -> dict[str, str]:
    return {p.relative_to(SAMPLE).as_posix(): p.read_text("utf-8")
            for p in SAMPLE.rglob("*") if p.is_file() and not any(x in SKIP_DIRS for x in p.parts)}


def project(project_id: str) -> dict:
    with lock:
        now = time.monotonic()
        expired = [pid for pid, item in sessions.items() if now - item.get("last_accessed", now) > SESSION_TTL]
        for pid in expired:
            sessions.pop(pid, None)
        if project_id not in sessions:
            raise KeyError("Project session expired. Load the sample project again.")
        sessions[project_id]["last_accessed"] = now
        return sessions[project_id]


def create_project(files: dict[str, str]) -> str:
    now = time.monotonic()
    with lock:
        expired = [pid for pid, item in sessions.items() if now - item.get("last_accessed", now) > SESSION_TTL]
        for pid in expired:
            sessions.pop(pid, None)
        if len(sessions) >= MAX_SESSIONS:
            oldest = min(sessions, key=lambda pid: sessions[pid].get("last_accessed", now))
            sessions.pop(oldest, None)
        pid = uuid.uuid4().hex
        sessions[pid] = {"files": files, "index": None, "pending": None, "undo": None, "last_accessed": now}
        return pid


def safe_path(name: str) -> str:
    return safe_relative_path(name)


def imports(text: str, path: str) -> list[str]:
    found = re.findall(r"(?:from|import)\s+['\"]([^'\"]+)['\"]|require\(['\"]([^'\"]+)['\"]\)|^\s*from\s+([\w.]+)\s+import", text, re.M)
    result = []
    for groups in found:
        module = next((v for v in groups if v), "")
        if module.startswith("."):
            base = Path(path).parent / module
            for candidate in (base, base.with_suffix(".js"), base.with_suffix(".py"), base / "index.js"):
                if candidate.as_posix() != path:
                    result.append(candidate.as_posix())
    return result


def index_files(files: dict[str, str]) -> dict:
    edges = {name: imports(text, name) for name, text in files.items()}
    reverse = {name: [] for name in files}
    for source, targets in edges.items():
        for target in targets:
            if target in reverse:
                reverse[target].append(source)
    return {"files": [{"path": name, "language": language(name), "imports": edges[name],
                       "dependents": reverse[name]} for name in sorted(files)],
            "count": len(files), "edges": edges}


def language(path: str) -> str:
    return {".js": "javascript", ".ts": "typescript", ".tsx": "typescript", ".py": "python",
            ".cpp": "cpp", ".h": "cpp", ".json": "json", ".md": "markdown"}.get(Path(path).suffix, "text")


def demo_plan(command: str, files: dict[str, str]) -> dict:
    """Plans are fixed sample data; never presented as live model output."""
    text = command.casefold()
    if "payment" in text or "crash" in text or "null" in text:
        before = files.get("payment.js", "")
        after = before.replace("  return user.card.number;", "  if (!user?.card?.number) {\n    throw new Error('A valid payment card is required');\n  }\n  return user.card.number;")
        checkout = files.get("checkout.js", "")
        checkout_after = checkout.replace("const cardNumber = getCardNumber(user);", "let cardNumber;\n  try {\n    cardNumber = getCardNumber(user);\n  } catch (error) {\n    return { ok: false, error: error.message };\n  }")
        return make_plan("payment.js", before, after, "checkout.js", checkout, checkout_after,
                         "Guard the missing card and handle the validation error at checkout.")
    if "signup" in text or "valid" in text:
        before = files.get("signup.js", "")
        after = before.replace("export function signup(user) {", "export function signup(user) {\n  if (!user?.email || !user.email.includes('@')) {\n    return { ok: false, error: 'A valid email is required' };\n  }")
        return make_plan("signup.js", before, after, None, None, None,
                         "Validate the email before creating a new account.")
    if "redundant" in text or "utils.py" in text or "helper" in text:
        before = files.get("utils.py", "")
        after = before.replace("\ndef format_label(value):\n    return str(value).strip().title()\n", "")
        report = files.get("report.py", "")
        report_after = report.replace("from utils import format_label\n", "")
        report_after = report_after.replace("format_label(name)", "str(name).strip().title()")
        return make_plan("utils.py", before, after, "report.py", report, report_after,
                         "Remove the duplicate helper and update its caller in the same change.")
    if "convert" in text and ("calculator.py" in text or "c++" in text):
        source = files.get("calculator.py", "")
        if source.strip() == "def add(left, right):\n    return left + right\n\n\ndef divide(left, right):\n    return left / right":
            content = "#include <stdexcept>\n\nint add(double left, double right) {\n    return left + right;\n}\n\ndouble divide(double left, double right) {\n    if (right == 0) {\n        throw std::invalid_argument(\"division by zero\");\n    }\n    return left / right;\n}\n"
            return {"id": uuid.uuid4().hex, "summary": "Create a C++ equivalent of calculator.py and preserve the Python source.",
                    "changes": [{"path": "calculator.cpp", "action": "create", "before": None, "after": content,
                                 "new_content": content, "reason": "Translate the bundled arithmetic functions into C++.", "removed_symbols": []}],
                    "audit": {"correct": ["calculator.py remains unchanged."], "missing": ["A C++ version does not exist yet."], "risks": ["The new C++ file is previewed; compile it locally before using it."]},
                    "checks": ["Created file path and size validated."], "replay": True, "provider": "Sample replay"}
    return {"summary": "I can prepare a plan for the bundled sample scenarios: payment crash, signup validation, or the redundant utils helper.",
            "changes": [], "clarification": "Choose a sample command to preview a scripted plan.", "checks": [], "replay": True}


def make_plan(path1, old1, new1, path2, old2, new2, summary, action2="modify"):
    changes = [{"path": path1, "action": "modify", "before": old1, "after": new1}]
    if path2:
        changes.append({"path": path2, "action": action2, "before": old2, "after": new2})
    return {"id": uuid.uuid4().hex, "summary": summary, "changes": changes,
            "audit": {"correct": ["Existing file relationships were indexed."],
                      "missing": ["The requested guard or sync behavior is missing."], "risks": []},
            "checks": ["Demo changes are scripted sample data; AI validation is unavailable without a provider key."],
            "replay": True}


class Handler(BaseHTTPRequestHandler):
    server_version = "LatticeVoice/0.1"

    def log_message(self, fmt, *args):
        return

    def send_json(self, data, status=200):
        raw = json.dumps(data).encode()
        self.send_response(status); self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw))); self.send_header("Cache-Control", "no-store")
        self.end_headers(); self.wfile.write(raw)

    def body(self):
        size = int(self.headers.get("Content-Length", "0"))
        if size > MAX_BODY: raise ValueError("Request too large")
        return json.loads(self.rfile.read(size) or b"{}")

    def allow_provider_request(self) -> bool:
        now = time.monotonic()
        with lock:
            window = request_windows[self.client_address[0]]
            while window and now - window[0] > 60:
                window.popleft()
            if len(window) >= 12:
                return False
            window.append(now)
        return True

    def do_GET(self):
        url = urlparse(self.path)
        if url.path == "/api/health":
            replay = os.getenv("SAMPLE_REPLAY", "true").lower() == "true"
            self.send_json({"ok": True, "stt": "ready" if os.getenv("GROQ_API_KEY", "").strip() else "browser_only",
                            "llm": "configured" if active_provider() else "sample_replay_only" if replay else "key_not_set",
                            "sample_replay": replay}); return
        parts = url.path.strip("/").split("/")
        if len(parts) == 4 and parts[:2] == ["api", "projects"] and parts[3] == "files":
            pid = parts[2]; name = parse_qs(url.query).get("path", [""])[0]
            try:
                state = project(pid); safe_name = safe_path(name)
                if safe_name not in state["files"]: self.send_json({"error": "File not found."}, 404); return
                self.send_json({"path": safe_name, "content": state["files"][safe_name]}); return
            except (KeyError, ValueError) as e: self.send_json({"error": str(e)}, 404); return
        if url.path == "/api/projects":
            pid = parse_qs(url.query).get("id", [""])[0]
            try: self.send_json({"id": pid, "files": project(pid)["files"]})
            except KeyError as e: self.send_json({"error": str(e)}, 404)
            return
        if url.path == "/api/download":
            pid = parse_qs(url.query).get("id", [""])[0]
            try: files = project(pid)["files"]
            except KeyError as e: self.send_json({"error": str(e)}, 404); return
            stream = BytesIO()
            with zipfile.ZipFile(stream, "w", zipfile.ZIP_DEFLATED) as archive:
                for name, content in files.items(): archive.writestr(name, content)
            raw = stream.getvalue(); self.send_response(200); self.send_header("Content-Type", "application/zip")
            self.send_header("Content-Disposition", 'attachment; filename="latticevoice-project.zip"')
            self.send_header("Content-Length", str(len(raw))); self.end_headers(); self.wfile.write(raw); return
        path = WEB / ("index.html" if url.path == "/" else url.path.lstrip("/"))
        try:
            resolved = path.resolve(); resolved.relative_to(WEB.resolve())
            raw = resolved.read_bytes(); typ = "text/html" if resolved.suffix == ".html" else "text/css" if resolved.suffix == ".css" else "text/javascript"
            self.send_response(200); self.send_header("Content-Type", typ + "; charset=utf-8")
            self.send_header("Content-Length", str(len(raw))); self.end_headers(); self.wfile.write(raw)
        except (ValueError, OSError): self.send_error(404)

    def do_POST(self):
        try:
            url = urlparse(self.path); parts = url.path.strip("/").split("/")
            if len(parts) == 4 and parts[:2] == ["api", "projects"] and parts[3] == "transcribe":
                if not self.allow_provider_request():
                    self.send_json({"error": "Too many provider requests. Wait a minute and try again."}, 429); return
                state = project(parts[2])
                size = int(self.headers.get("Content-Length", "0"))
                if size <= 0 or size > 10 * 1024 * 1024:
                    self.send_json({"error": "Audio must be non-empty and under 10 MB."}, 413); return
                result = transcribe(self.rfile.read(size), self.headers.get("Content-Type", "audio/webm").split(";")[0], state["files"])
                self.send_json(result); return
            body = self.body()
            if not isinstance(body, dict):
                self.send_json({"error": "Expected a JSON object."}, 400); return
            if url.path == "/api/projects":
                files = body.get("files", {})
                if not isinstance(files, dict) or len(files) > 100: self.send_json({"error": "Choose up to 100 project files."}, 413); return
                safe = {}; total = 0
                for raw_name, content in files.items():
                    name = safe_path(str(raw_name)); value = str(content)
                    total += len(value.encode())
                    if len(value.encode()) > 200_000 or total > 1_500_000: self.send_json({"error": "Project exceeds the 1.5 MB text limit."}, 413); return
                    safe[name] = value
                pid = create_project(safe)
                self.send_json({"id": pid, "files": safe}); return
            if url.path == "/api/projects/sample":
                files = read_sample(); pid = create_project(files)
                self.send_json({"id": pid, "files": files}); return
            if url.path == "/api/projects/blank":
                self.send_json({"id": create_project({}), "files": {}}); return
            if len(parts) < 3 or parts[1] != "projects": self.send_json({"error": "Route not found"}, 404); return
            state = project(parts[2]); action = parts[3] if len(parts) > 3 else ""
            route_plan_id = ""
            if len(parts) == 6 and parts[3] == "plans":
                route_plan_id, action = parts[4], parts[5]
            if action == "index":
                state["index"] = index_files(state["files"]); self.send_json(state["index"]); return
            if action == "commands":
                if active_provider() and not self.allow_provider_request():
                    self.send_json({"error": "Too many provider requests. Wait a minute and try again."}, 429); return
                command = str(body.get("text", ""))[:2000]
                if not state.get("index"):
                    state["index"] = index_files(state["files"])
                active_file = body.get("active_file")
                matches = ambiguous_target(command, state["files"])
                if matches:
                    pending = {"id": uuid.uuid4().hex, "summary": "Choose the file you mean.", "changes": [],
                               "clarification": "Did you mean auth.js or author.js?", "candidates": matches, "checks": [],
                               "audit": {"correct": [], "missing": [], "risks": []}, "replay": False}
                elif not active_provider() and os.getenv("SAMPLE_REPLAY", "true").lower() == "true":
                    pending = demo_plan(command, state["files"])
                    pending["provider"] = "Sample replay"
                    for change in pending.get("changes", []):
                        change["new_content"] = None if change["action"] == "delete" else change["after"]
                elif not active_provider():
                    pending = {"id": uuid.uuid4().hex, "summary": "A planning key is not configured.",
                               "changes": [], "clarification": "Add GEMINI_API_KEY or GROQ_API_KEY in the host environment, or enable SAMPLE_REPLAY for the scripted sample.",
                               "checks": [], "audit": {"correct": [], "missing": [], "risks": []}, "replay": False}
                else:
                    provider = active_provider()
                    try:
                        try:
                            pending, _ = request_plan(provider, command, state["files"], state["index"],
                                                      str(active_file) if active_file else None,
                                                      str(body.get("selection", "")), body.get("cursor_line"))
                        except ProviderError as exc:
                            # Gemini can return 429 or 5xx during temporary capacity
                            # issues. Use the configured Groq backup for those cases.
                            backup = fallback_provider()
                            if not backup or exc.status_code not in {401, 403, 429, 500, 502, 503, 504}:
                                raise
                            provider = backup
                            pending, _ = request_plan(provider, command, state["files"], state["index"],
                                                      str(active_file) if active_file else None,
                                                      str(body.get("selection", "")), body.get("cursor_line"))
                        if pending.get("changes"):
                            errors, checks = validate_plan(state["files"], pending["changes"])
                            if errors:
                                backup = fallback_provider()
                                if backup:
                                    repair_prompt = (f"Original request: {command[:2000]}\n\n"
                                                     f"Your previous plan failed safety validation:\n- " + "\n- ".join(errors) +
                                                     "\nReturn a corrected complete plan. Preserve intended behavior.")
                                    repaired = backup.plan(repair_prompt)
                                    repaired["replay"] = False; repaired["provider"] = backup.name
                                    errors, checks = validate_plan(state["files"], repaired.get("changes", []))
                                    pending = repaired
                                if errors:
                                    raise ProviderError("The proposed plan did not pass safety checks: " + "; ".join(errors[:5]))
                            pending["checks"] = list(pending.get("checks", [])) + checks
                    except ProviderError as exc:
                        self.send_json({"error": str(exc)}, 502); return
                    for change in pending.get("changes", []):
                        name = safe_path(change["path"])
                        change["before"] = state["files"].get(name)
                        change["after"] = change.get("new_content") or ""
                if pending.get("changes"):
                    pending["id"] = pending.get("id") or uuid.uuid4().hex
                    for change in pending["changes"]:
                        if "before" not in change:
                            change["before"] = state["files"].get(safe_path(change["path"]))
                        if "after" not in change:
                            change["after"] = change.get("new_content") or ""
                    # Validate scripted and provider plans through the same apply boundary.
                    errors, checks = validate_plan(state["files"], pending["changes"])
                    if errors:
                        self.send_json({"error": "Plan failed safety checks: " + "; ".join(errors[:5])}, 422); return
                    pending["checks"] = list(pending.get("checks", [])) + [item for item in checks if item not in pending.get("checks", [])]
                state["pending"] = pending if pending.get("changes") else None
                self.send_json({"stage": "awaiting_confirmation" if state["pending"] else "clarify",
                                "plan": pending, "notice": "Scripted sample replay" if pending.get("replay") else "Provider-generated plan"}); return
            if action == "apply":
                pending = state.get("pending")
                if not pending or pending["id"] != (route_plan_id or body.get("plan_id")): self.send_json({"error": "Plan missing or stale; request a fresh preview."}, 409); return
                snapshot = dict(state["files"])
                for change in pending["changes"]:
                    name = safe_path(change["path"])
                    if state["files"].get(name) != change["before"]: self.send_json({"error": "Files changed since this plan was created. Preview it again."}, 409); return
                for change in pending["changes"]:
                    name = safe_path(change["path"])
                    if change["action"] == "delete": state["files"].pop(name, None)
                    else: state["files"][name] = change["after"]
                state["undo"] = snapshot; state["pending"] = None; state["index"] = index_files(state["files"])
                self.send_json({"files": state["files"], "index": state["index"], "provider": pending.get("provider", "Sample replay"),
                                "replay": pending.get("replay", False), "message": "Changes applied. You can undo this update."}); return
            if action == "cancel":
                if route_plan_id and (not state.get("pending") or state["pending"].get("id") != route_plan_id):
                    self.send_json({"error": "Plan missing or stale."}, 409); return
                state["pending"] = None; self.send_json({"cancelled": True}); return
            if action == "undo":
                if state.get("undo") is None: self.send_json({"error": "There is no update to undo."}, 409); return
                state["files"] = state.pop("undo"); state["index"] = index_files(state["files"]); self.send_json({"files": state["files"], "index": state["index"]}); return
            if action == "files" and len(parts) == 4:
                name = safe_path(body.get("path", "")); content = str(body.get("content", ""))
                if len(content.encode()) > 200_000: self.send_json({"error": "File exceeds 200 KB."}, 413); return
                state["files"][name] = content; state["index"] = None; self.send_json({"path": name}); return
            self.send_json({"error": "Route not found"}, 404)
        except ProviderError as e: self.send_json({"error": str(e)}, 502)
        except (ValueError, KeyError, json.JSONDecodeError) as e: self.send_json({"error": str(e)}, 400)

    def do_PUT(self):
        try:
            url = urlparse(self.path); route_parts = url.path.strip("/").split("/")
            pid = route_parts[2] if len(route_parts) >= 4 and route_parts[:2] == ["api", "projects"] else ""
            state = project(pid); data = self.body(); name = safe_path(data.get("path", "")); content = str(data.get("content", ""))
            if len(content.encode()) > 200_000: self.send_json({"error": "File exceeds 200 KB."}, 413); return
            state["files"][name] = content; state["index"] = None; self.send_json({"saved": True})
        except (ValueError, KeyError, json.JSONDecodeError) as e: self.send_json({"error": str(e)}, 400)


def main():
    port = int(os.getenv("PORT", "8000"))
    server = ThreadingHTTPServer(("0.0.0.0", port), Handler)
    print(f"LatticeVoice listening on 0.0.0.0:{port}", flush=True)
    server.serve_forever()


if __name__ == "__main__": main()
