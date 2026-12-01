# LatticeVoice

LatticeVoice is a hosted, voice-first coding workspace. It opens a sample project or browser-selected folder, maps local imports, creates cross-file change plans, previews edits, and supports Apply, Cancel, and Undo.

## Deploy as a hosted website on Render

The repository includes `render.yaml` and a Dockerfile for a Render web service. The service binds to the port supplied by the host, serves the site and API over the same origin, and exposes `/api/health` for deployment health checks. Render provides HTTPS, which is required for browser microphone access on a public site.

1. Push this repository to GitHub.
2. In Render, create a **Blueprint** from the repository and review the `latticevoice` web service.
3. Deploy. The service starts in clearly labeled sample replay mode without API keys.
4. To enable live planning, add `GEMINI_API_KEY` or `GROQ_API_KEY` in the Render service environment settings. `GROQ_API_KEY` also enables Whisper transcription. Keep keys in Render's secret environment settings; never put real keys in `.env.example`, `render.yaml`, or Git history.

The included Blueprint uses the free plan and one instance. Project sessions and files live in server memory, so a restart clears them. Keep the service at one instance until session storage is moved to a shared store. For a public presentation, use a dedicated service and provider keys with suitable limits; uploaded source and voice audio are sent to the selected provider only when its feature is enabled. Review the provider's current data handling terms before using private project code.

## Run locally

The intended one-command start is:

```sh
docker compose up --build
```

Then open [http://localhost:3000](http://localhost:3000). Docker Desktop with Compose is required. The app starts without `.env` or API keys. `docker-compose.yml` passes optional keys through from the shell; copy `.env.example` to `.env` if you want a local place to keep them. The tracked `.env.example` contains blank placeholders; keep real values only in `.env` or the host's secret settings, and never commit `.env`.

On macOS, double-click `start.command` for the local version. It starts the server and opens the site at `http://localhost:8000`. Do not launch `frontend/index.html` directly; the interface needs the local API server.

This workspace currently uses Python's standard library for the HTTP server, so for a quick local run without Docker:

```sh
PORT=8000 python3 -m backend.app
```

Open [http://localhost:8000](http://localhost:8000). Local folder access uses the browser's folder picker. Microphone capture requires localhost or an HTTPS deployment. Google Chrome provides the best Web Speech live captions; other browsers can still use the typed backup from `⌘K` / `Ctrl+K`.

## Live demo path

1. Click **Load sample**. The sample contains eight small JS and Python files, including a missing payment-card guard, an unhandled checkout error, duplicate helpers, and similarly named `auth.js` / `author.js` files.
2. Click **Submit project**. The tree shows indexed status, and `checkout.js` appears as a dependent of `payment.js`.
3. Choose **Payment crash**, click **Dictate with Wispr Flow**, or open the command field with `⌘K` / `Ctrl+K`. With the command field focused, use your Wispr Flow desktop shortcut, speak “Payment.js ka crash debug karo,” then review the inserted text and choose **Preview**.
4. Review the side-by-side changes to both `payment.js` and `checkout.js`. The badge **SAMPLE REPLAY · SCRIPTED** stays visible. Click **Cancel** to leave all files untouched, or **Apply changes** to update both files.
5. Click **Undo this update** to restore the exact prior contents.
6. Repeat with **Signup validation**, **Remove duplicate helper**, or type “Convert calculator.py from Python to C++” to preview the bundled conversion replay.

Use **Open folder** to load a project folder as text files, **New file** to add a file, and **Download** to export the current workspace as a zip.

## Using Wispr Flow Pro

LatticeVoice is a hosted website, while Wispr Flow Pro is a desktop dictation app. The supported workflow is to focus LatticeVoice's command field and dictate into it with Wispr Flow; Wispr inserts its finished transcript into the field, then you review it and click **Preview**. On Mac the default Wispr shortcut is usually **Fn** (it can be changed in Wispr settings). On Windows, check the shortcut shown in Wispr settings. Every person using a hosted LatticeVoice page needs Wispr installed and signed in on their own device.

Wispr's public docs describe dictation into the active text field. They do not document a public audio-transcription SDK for a website to call, so LatticeVoice does not send mic audio to Wispr or claim the Pro desktop subscription is an API key. The round mic records locally in a browser-supported audio format, uses Groq Whisper when `GROQ_API_KEY` is configured, and keeps browser live captions as a fallback. Captured speech opens an editable review field; it is not sent for planning until you choose **Preview**.

## Working prototype features

- A three-panel web IDE shell, responsive layout, file explorer, editable code view, and side-by-side change preview.
- Folder and sample loading, in-memory isolated sessions, project indexing, and relative JavaScript import/dependent mapping.
- Provider-backed project planning through Gemini or Groq using structured JSON output, with the scripted sample-plan catalog available when no planning key is configured and `SAMPLE_REPLAY=true`.
- A safety validation step before Apply that checks paths, duplicate targets, file size, Python syntax, and newly introduced local imports.
- Apply confirmation, stale-content checks, all-or-nothing in-memory updates, dependency re-indexing, cancel, and one-level undo.
- Wispr Flow Pro dictation through the focused command field, plus browser microphone capture with live captions, Groq Whisper transcription when configured, and an editable transcript review before planning.
- Key status reporting, download zip, request and file size limits, and relative-path validation.

Provider features require valid API keys and network access from the host. Planning sends the project text and user request to Gemini or Groq. With the Wispr Flow field workflow, Wispr types the transcript into the page and LatticeVoice sends that text with the project only after you submit it for planning. Optional browser mic transcription can send audio to Groq. The scripted sample mode uses no external AI service. Without keys, the sample replay is the no-provider planning path.

## Architecture

```text
Browser (HTML/CSS/JavaScript IDE)
   │ relative HTTP requests
   ▼
Python HTTP server (one container)
   ├── per-session in-memory project files
   ├── import index + reverse dependency map
   ├── Gemini / Groq plan → validation → diff → apply/cancel/undo
   ├── Wispr Flow dictation into the focused command field (desktop app)
   ├── Groq Whisper audio transcription (optional browser mic fallback)
   ├── scripted sample replay when no planner key is configured
   └── static web assets + zip download
```

Each browser workspace receives a random in-memory session ID. Idle sessions expire after four hours, and the server keeps at most 100 projects; sessions are lost when the service restarts. Provider routes have a simple in-process request limit. This is suitable for a controlled prototype presentation, not an unrestricted public launch; add authentication and shared persistent storage before broader use.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8000` | HTTP bind port |
| `GEMINI_API_KEY` | empty | Gemini planning provider |
| `GROQ_API_KEY` | empty | Groq planning fallback and optional Whisper browser-mic transcription |
| `LLM_MODEL` | `gemini-3.8-flash` | Gemini model name |
| `LLM_FALLBACK_MODEL` | `openai/gpt-oss-120b` | Groq structured-output model |
| `STT_MODEL` | `whisper-large-v3` | Groq speech-to-text model |
| `SAMPLE_REPLAY` | `true` | Enable scripted scenarios when no planning key is set |

The container binds to `0.0.0.0` and reads `PORT`, so it can run on hosts that inject a port. Use HTTPS for a hosted microphone demo. Keep third-party keys in the host's secret store.

## Current scope

This is a working prototype, not a production IDE. Provider-generated output still needs human review before Apply; the validation step does not prove runtime correctness. The impact targets in the project brief (40% time saved, 85% cross-file reliability, and 70% plan approval without immediate undo) are goals, not measured results.
