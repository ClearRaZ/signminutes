"use strict";
const $ = (id) => document.getElementById(id);
const STORAGE_KEY = "signminutes.timeline.v1";

let entries = [];
let isSample = false;
let lastMinutesMarkdown = "";

const SAMPLE = [
  { speaker: "Signer", text: "Thanks everyone. Today we decide the launch date and who owns the demo video.", source: "sample" },
  { speaker: "Speaker", text: "We agreed to launch on January 20 with the upload mode first, because judges may not have a camera.", source: "sample" },
  { speaker: "Signer", text: "Decision: captions stay large by default and status is never shown by color alone.", source: "sample" },
  { speaker: "Speaker", text: "Alex will prepare the demo script by Friday and share it with the team.", source: "sample" },
  { speaker: "Signer", text: "Please check the action items after the meeting. Maria needs to confirm the venue by Monday.", source: "sample" },
];

function save() {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ entries, isSample })); } catch { /* storage full/blocked */ }
}
function load() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    entries = Array.isArray(parsed.entries) ? parsed.entries : [];
    isSample = Boolean(parsed.isSample);
  } catch { entries = []; }
}

function render() {
  const list = $("timeline");
  list.innerHTML = "";
  for (const e of entries) {
    const li = document.createElement("li");
    li.className = e.speaker === "Signer" ? "signer" : "speaker";
    const time = e.time ? new Date(e.time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
    li.innerHTML = `<span class="who"></span> <span class="meta"></span><br><span class="text"></span>`;
    li.querySelector(".who").textContent = e.speaker;
    li.querySelector(".meta").textContent = [time, e.source].filter(Boolean).join(" · ");
    li.querySelector(".text").textContent = e.text;
    list.appendChild(li);
  }
  $("timeline-empty").hidden = entries.length > 0;
  $("sample-banner").hidden = !isSample;
  save();
}

function addEntry(speaker, text, source) {
  const clean = String(text || "").trim();
  if (!clean) return;
  entries.push({ speaker, text: clean, source, time: new Date().toISOString() });
  render();
}

async function checkHealth() {
  try {
    const r = await fetch("/api/health");
    const j = await r.json();
    $("api-status").textContent = j.apiKeyConfigured
      ? "Status: API key configured on the server. Live and upload modes are available."
      : "Status: no API key on the server yet. Sample meeting, manual entry, minutes and export still work.";
  } catch {
    $("api-status").textContent = "Status: could not reach the SignMinutes server.";
  }
}

/* ---------- Upload mode ---------- */
function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

async function upload(kind) {
  const input = kind === "sign" ? $("file-sign") : $("file-audio");
  const status = $("upload-status");
  const file = input.files && input.files[0];
  if (!file) { status.textContent = "Choose a file first."; return; }
  if (file.size > 50 * 1024 * 1024) { status.textContent = "File is over about 50 MB. Please use a shorter clip."; return; }
  status.textContent = `Uploading ${file.name} and waiting for Sign-Speak… this can take a minute.`;
  try {
    const data = await fileToBase64(file);
    const r = await fetch(kind === "sign" ? "/api/sign-translations" : "/api/audio-transcriptions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ data, mimeType: file.type || (kind === "sign" ? "video/mp4" : "audio/mpeg") }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.message || `HTTP ${r.status}`);
    if (j.status !== "completed") throw new Error(`Job ended with status: ${j.status}`);
    const speaker = kind === "sign" ? "Signer" : "Speaker";
    if (j.segments && j.segments.length) j.segments.forEach((s) => addEntry(speaker, s.text, kind === "sign" ? "sign-upload" : "speech-upload"));
    else addEntry(speaker, j.text, kind === "sign" ? "sign-upload" : "speech-upload");
    status.textContent = "Done. Result added to the timeline.";
  } catch (err) {
    status.textContent = `Upload failed: ${err.message}`;
  }
}

/* ---------- Live WebRTC session ----------
   Flow per https://docs.sign-speak.com/guides/realtime :
   server mints a client secret -> browser posts SDP offer to
   POST /realtime/calls -> events arrive on the "sign-speak-events"
   data channel -> slr.start / slr.stop bracket each utterance.
   Exact SDP body/answer wrapping is parsed defensively and must be
   verified against a live session once an API key exists. */
let pc = null, dc = null, mediaStream = null, callUrl = null, clientSecret = null;
let signing = false, eventSeq = 0;

function liveStatus(msg) { $("live-status").textContent = msg; }
function sendEvent(type, extra) {
  if (dc && dc.readyState === "open") {
    dc.send(JSON.stringify({ type, event_id: `evt-${++eventSeq}`, ...(extra || {}) }));
  }
}

async function startLive() {
  liveStatus("Requesting a live session…");
  try {
    const r = await fetch("/api/realtime/client-secret", { method: "POST" });
    const j = await r.json();
    if (!r.ok) throw new Error(j.message || `HTTP ${r.status}`);
    clientSecret = j.clientSecret;

    mediaStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
    $("preview").srcObject = mediaStream;

    pc = new RTCPeerConnection({ iceServers: j.iceServers || [] });
    // Docs: the offer needs an audio section before the video section.
    const audioTrack = mediaStream.getAudioTracks()[0];
    const videoTrack = mediaStream.getVideoTracks()[0];
    if (audioTrack) pc.addTrack(audioTrack, mediaStream); else pc.addTransceiver("audio");
    if (videoTrack) pc.addTrack(videoTrack, mediaStream);
    dc = pc.createDataChannel("sign-speak-events");
    dc.onmessage = onRealtimeEvent;
    dc.onopen = () => liveStatus("Connected. Waiting for admission…");

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitIceComplete(pc);

    const callRes = await fetch(j.callsUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${clientSecret}`, "Content-Type": "application/sdp" },
      body: pc.localDescription.sdp,
    });
    if (!callRes.ok) throw new Error(`Opening the call returned HTTP ${callRes.status}.`);
    callUrl = callRes.headers.get("Location");
    const answerText = await callRes.text();
    let answerSdp = answerText;
    try { const parsed = JSON.parse(answerText); answerSdp = parsed.sdp || (parsed.answer && parsed.answer.sdp) || answerText; } catch { /* raw SDP */ }
    await pc.setRemoteDescription({ type: "answer", sdp: answerSdp });

    $("btn-live-start").disabled = true;
    $("btn-live-stop").disabled = false;
    liveStatus("Call open. Waiting for session.admitted…");
  } catch (err) {
    liveStatus(`Could not start live session: ${err.message}`);
    stopLive(false);
  }
}

function waitIceComplete(peer) {
  if (peer.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    const check = () => { if (peer.iceGatheringState === "complete") { peer.removeEventListener("icegatheringstatechange", check); resolve(); } };
    peer.addEventListener("icegatheringstatechange", check);
    setTimeout(resolve, 5000); // do not hang forever on gathering
  });
}

function onRealtimeEvent(event) {
  let msg;
  try { msg = JSON.parse(event.data); } catch { return; }
  const text = msg.text || (msg.transcript && msg.transcript.text) || "";
  switch (msg.type) {
    case "session.waiting":
      liveStatus(`In the waiting room${msg.queue_position ? `, position ${msg.queue_position}` : ""}.`);
      break;
    case "session.admitted":
      liveStatus("Admitted. Press “Start signing”, sign, then press “Stop signing”. Speech is transcribed automatically.");
      $("btn-sign-toggle").disabled = false;
      break;
    case "slr.transcript.delta":
      if (text) $("live-caption").textContent = text;
      break;
    case "slr.transcript.done":
      if (text) { addEntry("Signer", text, "live-sign"); $("live-caption").textContent = text; }
      break;
    case "asr.transcript.done":
      if (text) addEntry("Speaker", text, "live-speech");
      break;
    case "error":
      liveStatus(`Session error: ${msg.message || msg.code || "unknown"}`);
      break;
    case "session.ended":
      liveStatus(`Session ended (${msg.reason || "closed"}).`);
      stopLive(false);
      break;
  }
}

async function stopLive(hangUp = true) {
  if (hangUp && callUrl && clientSecret) {
    try {
      await fetch(callUrl.startsWith("http") ? callUrl : `https://api.sign-speak.com${callUrl}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${clientSecret}` },
      });
    } catch { /* closing the peer connection also ends the session */ }
  }
  if (dc) dc.close();
  if (pc) pc.close();
  if (mediaStream) mediaStream.getTracks().forEach((t) => t.stop());
  pc = dc = mediaStream = callUrl = clientSecret = null;
  signing = false;
  $("btn-live-start").disabled = false;
  $("btn-live-stop").disabled = true;
  $("btn-sign-toggle").disabled = true;
  $("btn-sign-toggle").textContent = "Start signing";
}

/* ---------- Minutes ---------- */
function generateMinutes() {
  const minutes = window.SignMinutes.buildMinutes(entries, {
    title: "SignMinutes meeting minutes",
    isSample,
  });
  lastMinutesMarkdown = window.SignMinutes.minutesToMarkdown(minutes);
  const out = $("minutes-output");
  const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const list = (items, renderItem, empty) =>
    items.length ? `<ul>${items.map(renderItem).join("")}</ul>` : `<p>${empty}</p>`;
  out.innerHTML =
    (isSample ? `<p class="banner">Sample meeting data for demonstration. Not API output.</p>` : "") +
    `<h3>Summary</h3>` + list(minutes.summary, (s) => `<li><strong>${esc(s.speaker)}:</strong> ${esc(s.text)}</li>`, "No summary lines extracted.") +
    `<h3>Decisions</h3>` + list(minutes.decisions, (d) => `<li>${esc(d.text)} <em>(${esc(d.speaker)})</em></li>`, "No decisions detected.") +
    `<h3>Action items</h3>` + list(minutes.actions, (a) =>
      `<li>${esc(a.text)}${a.owner ? ` — owner: <strong>${esc(a.owner)}</strong>` : ""}${a.due ? ` — due: <strong>${esc(a.due)}</strong>` : ""}</li>`,
      "No action items detected.");
  $("btn-export").disabled = false;
}

function exportMarkdown() {
  const blob = new Blob([lastMinutesMarkdown], { type: "text/markdown" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `signminutes-${new Date().toISOString().slice(0, 10)}.md`;
  a.click();
  URL.revokeObjectURL(a.href);
}

/* ---------- Wire up ---------- */
$("btn-upload-sign").addEventListener("click", () => upload("sign"));
$("btn-upload-audio").addEventListener("click", () => upload("audio"));
$("btn-live-start").addEventListener("click", startLive);
$("btn-live-stop").addEventListener("click", () => { stopLive(true); liveStatus("Session ended."); });
$("btn-sign-toggle").addEventListener("click", () => {
  signing = !signing;
  sendEvent(signing ? "slr.start" : "slr.stop");
  $("btn-sign-toggle").textContent = signing ? "Stop signing" : "Start signing";
  liveStatus(signing ? "Recognizing signing…" : "Finishing utterance…");
});
$("manual-form").addEventListener("submit", (e) => {
  e.preventDefault();
  addEntry($("manual-speaker").value, $("manual-text").value, "manual");
  $("manual-text").value = "";
});
$("btn-sample").addEventListener("click", () => {
  entries = SAMPLE.map((s) => ({ ...s, time: new Date().toISOString() }));
  isSample = true;
  render();
});
$("btn-clear").addEventListener("click", () => { entries = []; isSample = false; render(); });
$("btn-minutes").addEventListener("click", generateMinutes);
$("btn-export").addEventListener("click", exportMarkdown);

load();
render();
checkHealth();
