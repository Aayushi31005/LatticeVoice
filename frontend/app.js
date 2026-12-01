const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const state = { id: null, files: {}, index: null, active: null, plan: null, busy: false,
  undo: false, recognition: null, transcript: "", stream: null, recorder: null, chunks: [],
  audio: null, analyser: null, frame: null, speechEnd: false, rmsMax: 0, started: 0,
  sttReady: false, sampleReplay: true, spaceVoice: false };
const API = "/api";
const unclearLine = "I couldn't catch that clearly due to background noise. Could you repeat?";

async function request(path, options = {}) {
  const response = await fetch(API + path, { headers: { "Content-Type": "application/json" }, ...options });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Request failed (${response.status})`);
  return body;
}
function post(path, data = {}) { return request(path, { method: "POST", body: JSON.stringify(data) }); }
function esc(value) { return String(value).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]); }
function toast(message, error = false) {
  const node = $("#toast"); node.textContent = message; node.classList.toggle("error", error); node.classList.remove("hidden");
  clearTimeout(toast.timer); toast.timer = setTimeout(() => node.classList.add("hidden"), 3200);
}
function setMessage(message) { $("#assistant-message p").textContent = message; }
function setBusy(value) { state.busy = value; document.body.classList.toggle("busy", value); }
function explainError(error) {
  const message = String(error?.message || error || "Something went wrong.");
  if (/HTTP 503|high demand|overloaded|UNAVAILABLE/i.test(message)) return "The AI service is temporarily busy. Your request is kept in the command field; try Preview again in a moment.";
  if (/HTTP 429|Too many provider requests|rate.?limit/i.test(message)) return "The service is receiving too many requests. Your request is kept in the command field; wait a minute and retry.";
  if (/HTTP 401|HTTP 403|API key not valid|UNAUTHENTICATED|ACCESS_TOKEN_TYPE_UNSUPPORTED/i.test(message)) return "The configured AI provider rejected its key. A backup is used when configured; otherwise update the provider key in Render’s environment settings and retry.";
  if (/Failed to fetch|NetworkError|Load failed/i.test(message)) return "The connection was interrupted. Your request is kept in the command field; check your connection and retry.";
  return message;
}
function isAffirmativeApproval(phrase) {
  const saysNo = /\b(?:no|not|dont|never|cancel|stop|wait|hold on|wrong)\b/.test(phrase);
  return !saysNo && (
    /^(?:yes|yeah|yep|sure|okay|ok|confirm(?:ed)?|approve(?:d)?|go ahead|proceed|haan|han|theek hai|kar do)\b/.test(phrase) ||
    /\b(?:do it|execute (?:it|this|that|the command|the changes)|run (?:it|this|that)|apply (?:it|this|that|the changes))\b/.test(phrase) ||
    /\b(?:i want|please)\b.{0,45}\b(?:execute|executed|apply|applied|run)\b/.test(phrase) ||
    /\b(?:this|that) is (?:the command|correct|right)\b.{0,45}\b(?:execute|apply|run)\b/.test(phrase) ||
    /^(?:हाँ|हां|जी|ठीक है|कर दो)/u.test(phrase)
  );
}
function addHistory(message, stateText = "DONE") {
  const history = $("#history-items"); if (history.classList.contains("history-empty")) { history.className = ""; history.innerHTML = ""; }
  const item = document.createElement("div"); item.className = "history-item"; item.textContent = message;
  const tag = document.createElement("span"); tag.textContent = stateText; item.append(tag); history.prepend(item);
}
function setStage(active = -1) {
  $$(".stage", $("#stage-tracker")).forEach((node, i) => { node.classList.toggle("active", i === active); node.classList.toggle("done", active > i); });
}
function setTranscript(text) { $("#transcript").textContent = text; }
function languageTag(path) { return ({ javascript: "JavaScript", python: "Python", typescript: "TypeScript", cpp: "C++", json: "JSON", markdown: "Markdown" })[extensionLanguage(path)] || "Plain text"; }
function extensionLanguage(path) { const ext = path.split(".").pop(); return ({ js: "javascript", py: "python", ts: "typescript", tsx: "typescript", cpp: "cpp", h: "cpp", json: "json", md: "markdown" })[ext] || "text"; }
function fileClass(path) { return path.endsWith(".py") ? "py" : path.endsWith(".md") ? "md" : "js"; }
function renderTree() {
  const container = $("#file-tree"); const files = [...new Set([...Object.keys(state.files), ...(state.plan?.changes || []).map(change => change.path)])].sort();
  $("#file-count").textContent = files.length ? String(files.length).padStart(2, "0") : "—";
  if (!files.length) { container.innerHTML = '<div class="empty-tree">Load a project to map<br>its files and dependencies.</div>'; return; }
  container.innerHTML = files.map(path => {
    const action = state.plan?.changes?.find(x => x.path === path)?.action;
    const glyph = fileClass(path) === "py" ? "PY" : fileClass(path) === "md" ? "MD" : "JS";
    return `<div class="file-row ${path === state.active ? "selected" : ""} ${action ? "affected" : ""}" data-path="${esc(path)}" data-action="${esc(action || "")}"><span class="ficon ${fileClass(path)}">${glyph}</span><span class="fpath">${esc(path)}</span><i class="indexed-dot"></i></div>`;
  }).join("");
  $$(".file-row", container).forEach(row => row.addEventListener("click", () => openFile(row.dataset.path)));
}
function openFile(path) {
  if (!(path in state.files)) return;
  state.active = path; state.plan = null; renderTree(); renderPlan(null); $("#diff-view").classList.add("hidden"); $("#editor-view").classList.remove("hidden");
  $("#active-tab-name").textContent = path; $("#breadcrumbs").textContent = `sample-project / ${path}`; $("#language-tag").textContent = languageTag(path); $("#editor-mode").textContent = "EDITOR";
  const lines = state.files[path].split("\n");
  $("#editor-view").innerHTML = `<div class="code-editor"><div class="line-numbers">${lines.map((_, i) => i + 1).join("\n")}</div><textarea spellcheck="false" aria-label="${esc(path)} source code">${esc(state.files[path])}</textarea></div>`;
  const editor = $("#editor-view textarea");
  editor.addEventListener("input", () => { state.files[path] = editor.value; $("#editor-mode").textContent = "EDITING"; clearTimeout(openFile.timer); openFile.timer = setTimeout(() => saveFile(path), 350); });
  editor.addEventListener("scroll", () => { $(".line-numbers").scrollTop = editor.scrollTop; });
}
async function saveFile(path) {
  if (!state.id || !path) return;
  try { await request(`/projects/${state.id}/files`, { method: "PUT", body: JSON.stringify({ path, content: state.files[path] }) }); $("#editor-mode").textContent = "SAVED"; }
  catch (error) { toast(error.message, true); }
}
async function loadSample() {
  try { setBusy(true); const data = await post("/projects/sample"); startProject(data, "latticevoice-sample"); await indexProject(); toast("Sample project loaded"); }
  catch (error) { toast(error.message, true); }
  finally { setBusy(false); }
}
function startProject(data, name) {
  state.id = data.id; state.files = data.files || {}; state.index = null; state.plan = null; state.undo = false;
  $("#project-name").textContent = name; $(".live-dot").classList.add("on"); $("#download").href = `${API}/download?id=${encodeURIComponent(state.id)}`;
  $("#quick-prompts").classList.remove("hidden"); renderTree(); renderPlan(null); setMessage("Project loaded. Submit it to map imports and dependencies before planning a change.");
  if (Object.keys(state.files).length) openFile(Object.keys(state.files).sort()[0]);
}
async function indexProject() {
  if (!state.id) return toast("Load a project first", true);
  try {
    setBusy(true); setStage(0); $("#editor-mode").textContent = "INDEXING";
    const data = await post(`/projects/${state.id}/index`); state.index = data; renderTree();
    setMessage(`Indexed ${data.count} project files. What would you like to work on?`); setTranscript(`Indexed ${data.count} project files. What would you like to work on?`);
    $("#editor-mode").textContent = "INDEXED"; setStage(-1); addHistory(`Indexed ${data.count} project files`); toast(`Indexed ${data.count} project files`);
  } catch (error) { toast(error.message, true); }
  finally { setBusy(false); }
}
function renderDiff(plan) {
  $("#editor-view").classList.add("hidden"); const box = $("#diff-view"); box.classList.remove("hidden");
  if (!plan?.changes?.length) { box.innerHTML = `<div class="clarify">${esc(plan?.clarification || "No applicable sample plan was found.")}</div>`; return; }
  box.innerHTML = plan.changes.map(change => {
    const oldLines = (change.before || "").split("\n"); const newLines = (change.after || "").split("\n");
    const old = oldLines.map(line => `<pre class="minus">− ${esc(line)}</pre>`).join("");
    const fresh = newLines.map(line => `<pre class="plus">+ ${esc(line)}</pre>`).join("");
    return `<section class="diff-file"><div class="diff-head"><span>${esc(change.path)}</span><small>${esc(change.action.toUpperCase())} · ${change.action === "delete" ? "REMOVE" : "PREVIEW"}</small></div><div class="diff-columns"><div class="diff-col"><div class="diff-label old">BEFORE</div><div class="code-lines old">${old || "<pre>(file removed)</pre>"}</div></div><div class="diff-col"><div class="diff-label new">AFTER</div><div class="code-lines new">${fresh || "<pre>(file removed)</pre>"}</div></div></div></section>`;
  }).join("");
}
function renderPlan(plan) {
  const card = $("#plan-card");
  if (!plan) { card.classList.add("hidden"); card.innerHTML = ""; return; }
  card.classList.remove("hidden");
  if (!plan.changes?.length) {
    const chips = (plan.candidates || []).map(path => `<button class="candidate-chip" data-target="${esc(path)}">${esc(path)}</button>`).join("");
    card.innerHTML = `<div class="plan-top"><span class="plan-title">Need a target</span><span class="replay-badge">${plan.replay ? "SAMPLE REPLAY" : "CLARIFICATION"}</span></div><div class="clarify">${esc(plan.clarification || "No safe plan was returned.")}${chips ? `<div class="candidate-chips">${chips}</div>` : ""}</div>`;
    $$(".candidate-chip", card).forEach(button => button.addEventListener("click", () => {
      const target = button.dataset.target; state.plan = null; renderPlan(null); makePlan(`${state.lastCommand} in ${target}`);
    }));
    return;
  }
  const badge = plan.replay ? "SAMPLE REPLAY · SCRIPTED" : `AI PLAN · ${esc(plan.provider || "provider")}`;
  card.innerHTML = `<div class="plan-top"><span class="plan-title">Review proposed changes</span><span class="replay-badge">${badge}</span></div><p class="plan-summary">${esc(plan.summary)}</p><div class="plan-files">${plan.changes.map(c => `<div class="plan-file"><span>${esc(c.path)}</span><em>${esc(c.action)}</em></div>`).join("")}</div><div class="plan-audit">${(plan.audit?.correct || []).map(esc).join("<br>")}${plan.audit?.missing?.length ? `<br>${plan.audit.missing.map(esc).join("<br>")}` : ""}<br><br>${(plan.checks || []).map(esc).join("<br>")}</div><div class="plan-actions"><button class="apply-btn" id="apply-plan">Apply changes →</button><button class="cancel-btn" id="cancel-plan">Cancel</button></div>`;
  $("#apply-plan").addEventListener("click", applyPlan); $("#cancel-plan").addEventListener("click", cancelPlan);
}
async function makePlan(command) {
  if (!state.id) { toast("Load a project first", true); return; }
  const phrase = command.toLocaleLowerCase().replace(/[.!?,؛،]/g, "").replace(/[’']/g, "").trim().replace(/\s+/g, " ");
  const cancelPhrases = ["cancel", "cancel karo", "mat karo", "apply mat karo", "nahi", "rehne do", "रहने दो", "कैंसल"];
  const applyPhrases = ["apply", "apply it", "apply karo", "haan kar do", "haan kardo", "हाँ कर दो", "हाँ करदो", "अप्लाई"];
  if (["undo", "undo it", "undo karo", "वापस करो"].includes(phrase) && state.undo) return undoPlan();
  if (["read my project", "read project", "मेरे प्रोजेक्ट को पढ़ो"].includes(phrase)) return indexProject();
  if (state.plan?.changes?.length) {
    if (cancelPhrases.includes(phrase)) return cancelPlan();
    if (applyPhrases.includes(phrase) || isAffirmativeApproval(phrase)) return applyPlan();
    setMessage("A plan is waiting. Say “apply”, “yes/confirm”, or that you want it executed to apply these changes. Say “cancel” to leave files untouched.");
    setTranscript("Say “apply” or confirm that you want these changes executed, or say “cancel”."); toast("Plan is waiting for your confirmation"); return;
  }
  state.lastCommand = command;
  if (!state.index) await indexProject();
  if (state.active) await saveFile(state.active);
  try {
    setBusy(true); setStage(0); setMessage("Reading the full project and checking its dependencies…"); setTranscript(command); $("#editor-mode").textContent = "PLANNING";
    await pause(300); setStage(1); await pause(260); setStage(2);
    const result = await post(`/projects/${state.id}/commands`, { text: command, active_file: state.active });
    state.plan = result.plan; renderPlan(result.plan); renderDiff(result.plan); renderTree(); setStage(3);
    if (result.plan.changes?.length) {
      setMessage("Review the affected files and diff. Nothing is written until you click Apply.");
      $("#editor-mode").textContent = "AWAITING APPLY"; addHistory(command, "PLAN"); toast("Plan ready — no files changed");
    } else { setMessage(result.plan.clarification); $("#editor-mode").textContent = "NEEDS TARGET"; toast("Clarification needed"); }
  } catch (error) { const message = explainError(error); setMessage(message); toast(message, true); $("#editor-mode").textContent = "ERROR"; }
  finally { setBusy(false); }
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function applyPlan() {
  if (!state.plan || state.busy) return;
  try {
    const focusPath = state.plan.changes[0]?.path;
    setBusy(true); $("#editor-mode").textContent = "APPLYING";
    const result = await post(`/projects/${state.id}/apply`, { plan_id: state.plan.id });
    state.files = result.files; state.index = result.index; state.undo = true; state.plan = null; renderTree();
    if (focusPath && state.files[focusPath]) openFile(focusPath);
    setMessage("Done. Updated the planned files and synced their dependents."); $("#editor-mode").textContent = "APPLIED";
    const provider = result.replay ? "SAMPLE REPLAY · SCRIPTED" : result.provider || "Plan";
    $("#plan-card").classList.remove("hidden"); $("#plan-card").innerHTML = `<div class="plan-top"><span class="plan-title">Update applied</span><span class="replay-badge">${esc(provider)}</span></div><p class="plan-summary">All planned files were updated. The project dependency map has been refreshed.</p><button class="undo-btn" id="undo-plan">↶ Undo this update</button>`;
    $("#undo-plan").addEventListener("click", undoPlan); addHistory("Applied project plan", "APPLIED"); toast("Changes applied atomically");
  } catch (error) { toast(error.message, true); setMessage(error.message); }
  finally { setBusy(false); }
}
async function cancelPlan() {
  if (!state.plan) return;
  try { await post(`/projects/${state.id}/cancel`, { plan_id: state.plan.id }); state.plan = null; renderPlan(null); renderDiff(null); renderTree(); setMessage("Plan cancelled. No project files were changed."); $("#editor-mode").textContent = "CANCELLED"; toast("Plan cancelled"); }
  catch (error) { toast(error.message, true); }
}
async function undoPlan() {
  try { const result = await post(`/projects/${state.id}/undo`); state.files = result.files; state.index = result.index; state.undo = false; renderTree(); openFile(state.active && state.files[state.active] ? state.active : Object.keys(state.files)[0]); $("#plan-card").classList.add("hidden"); setMessage("Undo complete. The project has been restored to its previous state."); $("#editor-mode").textContent = "RESTORED"; addHistory("Undid the last update", "UNDO"); toast("Previous project state restored"); }
  catch (error) { toast(error.message, true); }
}
function openCommandDialog(value = null, note = "Enter submits · Esc closes · Wispr Flow must be installed and signed in on this device") {
  const field = $("#command-input");
  if (value !== null) field.value = value;
  $(".dialog-note").textContent = note;
  if (!$("#command-dialog").open) $("#command-dialog").showModal();
  setTimeout(() => { field.focus(); field.setSelectionRange(field.value.length, field.value.length); }, 40);
}
async function sendTyped() {
  const field = $("#command-input"); const command = field.value.trim(); if (!command || state.busy) return;
  $("#command-dialog").close(); await makePlan(command);
  if ($("#editor-mode").textContent === "ERROR") {
    openCommandDialog(command, "Your request is kept here. Edit it or choose Preview to retry.");
  } else field.value = "";
}
async function uploadFolder(files) {
  const entries = [...files].filter(f => !f.webkitRelativePath.split("/").some(part => [".git", "node_modules", ".venv", "venv", "dist", "build"].includes(part)));
  if (!entries.length) return toast("No project files found", true);
  if (entries.length > 100) return toast("Choose up to 100 files", true);
  try {
    setBusy(true); const data = {};
    for (const file of entries) { if (file.size > 200000) throw new Error(`${file.name} exceeds 200 KB`); data[file.webkitRelativePath.split("/").slice(1).join("/") || file.name] = await file.text(); }
    const result = await post("/projects", { files: data }); const first = entries[0].webkitRelativePath.split("/")[0] || "uploaded-project";
    startProject(result, first); await indexProject();
  } catch (error) { toast(error.message, true); }
  finally { setBusy(false); }
}
function newFile() {
  if (!state.id) return toast("Load or open a project first", true);
  const path = prompt("New file path", "src/new-file.js"); if (!path) return;
  if (path.startsWith("/") || path.split(/[\\/]/).includes("..")) return toast("Use a relative project path", true);
  state.files[path] = ""; state.index = null; renderTree(); openFile(path); saveFile(path); toast(`Created ${path}`);
}
async function health() {
  if (location.protocol === "file:") {
    setMessage("To use LatticeVoice, start the local server with start.command, then open http://localhost:8000.");
    toast("Start LatticeVoice with start.command to enable project features", true); return;
  }
  try { const status = await request("/health");
    state.sttReady = status.stt === "ready"; state.sampleReplay = Boolean(status.sample_replay);
    $("#stt-status").classList.toggle("ready", state.sttReady); $("#stt-status").innerHTML = `<span class="status-light"></span> STT · ${state.sttReady ? "Whisper ready" : "Browser captions"}`;
    const aiConfigured = status.llm === "configured" || status.llm === "ready";
    $("#ai-status").classList.toggle("ready", aiConfigured);
    $("#ai-status").innerHTML = `<span class="status-light"></span> AI · ${aiConfigured ? "Key configured" : status.llm === "sample_replay_only" ? "Sample replay" : "Key not set"}`;
  } catch { setMessage("API unavailable. Start LatticeVoice with start.command, then open http://localhost:8000."); }
}
function drawIdleWave() {
  const canvas = $("#waveform"), ctx = canvas.getContext("2d"); let phase = 0;
  const draw = () => { if (state.analyser) return; phase += .017; const w = canvas.width, h = canvas.height; ctx.clearRect(0, 0, w, h); ctx.beginPath();
    for (let x = 0; x < w; x++) { const y = h / 2 + Math.sin(x * .035 + phase) * 2.1 * Math.sin(x / w * Math.PI) + Math.sin(x * .09 - phase * 2) * .9; x ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }
    ctx.strokeStyle = "rgba(92,220,213,.43)"; ctx.lineWidth = 1.2; ctx.stroke(); requestAnimationFrame(draw);
  }; drawIdleWave.id = requestAnimationFrame(draw);
}
function drawLiveWave() {
  if (!state.analyser) return;
  const canvas = $("#waveform"), ctx = canvas.getContext("2d"), data = new Uint8Array(state.analyser.frequencyBinCount);
  const draw = () => { if (!state.analyser) return; state.analyser.getByteTimeDomainData(data); ctx.clearRect(0, 0, canvas.width, canvas.height); ctx.beginPath(); let sum = 0;
    for (let x = 0; x < canvas.width; x++) { const i = Math.floor(x * data.length / canvas.width), value = (data[i] - 128) / 128; sum += value * value; const y = canvas.height / 2 + value * canvas.height * .82; x ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }
    state.rmsMax = Math.max(state.rmsMax, Math.sqrt(sum / canvas.width)); ctx.strokeStyle = "#68e3da"; ctx.lineWidth = 1.8; ctx.shadowColor = "#68e3da"; ctx.shadowBlur = 8; ctx.stroke(); ctx.shadowBlur = 0; state.frame = requestAnimationFrame(draw);
  }; draw();
}
async function startVoice() {
  if (state.busy) return;
  if (!navigator.mediaDevices?.getUserMedia) { $("#voice-hint").textContent = "Microphone access needs localhost or HTTPS."; return; }
  try {
    state.stream = await navigator.mediaDevices.getUserMedia({ audio: { noiseSuppression: true, echoCancellation: true, autoGainControl: true } });
    const AudioContextType = window.AudioContext || window.webkitAudioContext;
    if (AudioContextType) { state.audio = new AudioContextType(); await state.audio.resume(); const source = state.audio.createMediaStreamSource(state.stream); state.analyser = state.audio.createAnalyser(); state.analyser.fftSize = 512; source.connect(state.analyser); }
    if (!window.MediaRecorder) throw new Error("Audio recording is not supported in this browser. Use Wispr Flow or the command field.");
    const mimeType = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"].find(type => MediaRecorder.isTypeSupported(type));
    if (!mimeType) throw new Error("This browser cannot record a supported audio format. Use Wispr Flow or the command field.");
    state.recordingMime = mimeType.split(";")[0]; state.chunks = []; state.recorder = new MediaRecorder(state.stream, { mimeType });
    state.recorder.ondataavailable = e => { if (e.data.size) state.chunks.push(e.data); };
    state.recorder.onerror = () => { setTranscript("Recording stopped unexpectedly. Please try again or use the command field."); };
    state.recorder.start(250); state.started = Date.now(); state.rmsMax = 0; state.transcript = ""; state.recognitionError = "";
    const Speech = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (Speech) { state.recognition = new Speech(); state.recognition.lang = "en-IN"; state.recognition.interimResults = true; state.recognition.continuous = true;
      state.recognition.onresult = e => { state.transcript = Array.from(e.results, result => result[0].transcript).join(" ").trim(); setTranscript(state.transcript || "Listening…"); };
      state.recognition.onerror = e => { state.recognitionError = e.error || "speech recognition unavailable"; $("#voice-hint").textContent = "Live captions paused; the recording is still being transcribed when you finish."; };
      $("#voice-hint").textContent = "Live captions · speak naturally in English or Hinglish";
      try { state.recognition.start(); } catch (error) { state.recognitionError = error.message; state.recognition = null; $("#voice-hint").textContent = state.sttReady ? "Whisper will transcribe the recording when you finish." : "Live captions are unavailable. Use Wispr Flow or the command field."; }
    } else { $("#voice-hint").textContent = state.sttReady ? "Speak, then click to finish. Whisper will transcribe the recording." : "Live captions need Chrome. Use Wispr Flow or the command field."; }
    $("#mic").classList.add("listening"); $("#mic").setAttribute("aria-pressed", "true"); $("#mic-label").textContent = "Listening… click to finish"; $("#mic-sub").textContent = "Your recording stays open for review before planning"; $("#voice-stage").classList.add("listening"); $("#editor-mode").textContent = "LISTENING"; setTranscript("Listening…"); drawLiveWave();
  } catch (error) { stopTracks(); if (state.audio) { state.audio.close(); state.audio = null; } toast(error.message || "Microphone permission is unavailable", true); setMessage(error.message || "Microphone permission is unavailable."); }
}
async function stopVoice() {
  if (!state.recorder) return;
  const recorder = state.recorder; state.recorder = null;
  const recognition = state.recognition;
  const captionsFinished = recognition ? new Promise(resolve => {
    const previousEnd = recognition.onend; let settled = false;
    const finish = () => { if (settled) return; settled = true; resolve(); };
    recognition.onend = event => { previousEnd?.(event); finish(); };
    setTimeout(finish, 900); try { recognition.stop(); } catch { finish(); }
  }) : Promise.resolve();
  await new Promise(resolve => { recorder.addEventListener("stop", resolve, { once: true }); try { recorder.stop(); } catch { resolve(); } });
  await captionsFinished;
  state.stream?.getTracks().forEach(track => track.stop()); state.stream = null; state.analyser = null; cancelAnimationFrame(state.frame); state.audio?.close(); state.audio = null;
  $("#mic").classList.remove("listening"); $("#mic").setAttribute("aria-pressed", "false"); $("#mic-label").textContent = "Start speaking"; $("#mic-sub").textContent = state.sttReady ? "Whisper transcription · review before Preview" : "Browser captions · review before Preview"; $("#voice-stage").classList.remove("listening");
  let command = state.transcript.trim(); const recordingDuration = Date.now() - state.started;
  const audio = new Blob(state.chunks, { type: state.recordingMime || "audio/webm" });
  if (recordingDuration < 400 || audio.size < 700) {
    setTranscript(unclearLine); setMessage(unclearLine); $("#editor-mode").textContent = "REPEAT REQUESTED";
  } else if (state.sttReady && state.id) {
    setBusy(true); setTranscript("Transcribing speech…"); $("#editor-mode").textContent = "TRANSCRIBING";
    try {
      const response = await fetch(`${API}/projects/${state.id}/transcribe`, { method: "POST", headers: { "Content-Type": state.recordingMime || "audio/webm" }, body: audio });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || `Transcription failed (${response.status})`);
      const whisperText = String(result.transcript || "").trim();
      command = result.unclear && state.transcript.trim() ? state.transcript.trim() : whisperText || state.transcript.trim();
      if (!command) { setTranscript(unclearLine); setMessage(unclearLine); $("#editor-mode").textContent = "REPEAT REQUESTED"; }
      else {
        const source = result.unclear && state.transcript.trim() ? "Live captions (Whisper was unclear)" : "Whisper transcript";
        setTranscript(`${source} · ${command}`); setMessage("Review the captured words, correct anything that was missed, then choose Preview.");
        $("#editor-mode").textContent = "REVIEW TRANSCRIPT"; setBusy(false);
        openCommandDialog(command, "Check the transcript, correct it if needed, then choose Preview. Nothing is sent until you do.");
      }
    } catch (error) {
      command = state.transcript.trim();
      if (command) {
        setTranscript(`Live captions · ${command}`); setMessage("Whisper was unavailable. Review the live captions and correct them before Preview.");
        $("#editor-mode").textContent = "REVIEW TRANSCRIPT"; setBusy(false);
        openCommandDialog(command, "Whisper was unavailable. Review or correct these live captions before Preview.");
      } else {
        const message = explainError(error); setMessage(message); setTranscript(message); toast(message, true); $("#editor-mode").textContent = "ERROR";
      }
    } finally { setBusy(false); }
  } else if (command) {
    setTranscript(`Browser transcript · ${command}`); setMessage("Review the captured words, correct anything that was missed, then choose Preview.");
    $("#editor-mode").textContent = "REVIEW TRANSCRIPT";
    openCommandDialog(command, "Check the live captions, correct them if needed, then choose Preview.");
  } else {
    const guidance = state.recognitionError ? "Live captions stopped. Try speaking again, or use Wispr Flow or the command field." : unclearLine;
    setTranscript(guidance); setMessage(guidance); $("#editor-mode").textContent = "REPEAT REQUESTED";
  }
  state.recognition = null;
}
function stopTracks() { try { state.recognition?.abort(); } catch {} state.recognition = null; state.stream?.getTracks().forEach(track => track.stop()); state.stream = null; state.analyser = null; state.recorder = null; state.audio?.close(); state.audio = null; cancelAnimationFrame(state.frame); $("#mic").classList.remove("listening"); $("#mic").setAttribute("aria-pressed", "false"); $("#voice-stage").classList.remove("listening"); }
function bind() {
  $("#load-sample").addEventListener("click", loadSample); $("#welcome-load").addEventListener("click", loadSample);
  $("#wispr-dictate").addEventListener("click", openCommandDialog);
  $("#submit-project").addEventListener("click", indexProject); $("#open-folder").addEventListener("click", () => $("#folder-input").click());
  $("#folder-input").addEventListener("change", e => uploadFolder(e.target.files)); $("#new-file").addEventListener("click", newFile);
  $$(".quick-prompts button").forEach(button => button.addEventListener("click", () => makePlan(button.dataset.command)));
  $("#mic").addEventListener("click", () => state.recorder ? stopVoice() : startVoice());
  $("#typed-toggle").addEventListener("click", openCommandDialog); $("#command-send").addEventListener("click", sendTyped);
  $("#command-input").addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); sendTyped(); } });
  $("#command-dialog").addEventListener("click", e => { if (e.target === $("#command-dialog")) $("#command-dialog").close(); });
  document.addEventListener("keydown", e => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); openCommandDialog(); return; }
    if (e.code === "Space" && !e.repeat && !$("#command-dialog").open && document.activeElement.closest(".assistant-panel")) {
      e.preventDefault(); if (!state.recorder) { state.spaceVoice = true; startVoice(); }
    }
  });
  document.addEventListener("keyup", e => {
    if (e.code === "Space" && state.spaceVoice) { e.preventDefault(); state.spaceVoice = false; if (state.recorder) stopVoice(); }
  });
  window.addEventListener("blur", () => { state.spaceVoice = false; if (state.recorder) stopVoice(); });
}
bind(); health(); drawIdleWave();
