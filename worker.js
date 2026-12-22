/**
 * SignMinutes — single-file Cloudflare Worker.
 *
 * Static frontend (embedded below, byte-for-byte copies of ../public/*)
 * plus a thin proxy for the Sign-Speak API, mirroring ../server.js routes:
 *   GET  /api/health
 *   GET  /api/models
 *   POST /api/sign-translations
 *   POST /api/audio-transcriptions
 *   POST /api/realtime/client-secret
 *
 * The secret key comes only from the Worker secret SIGN_SPEAK_API_KEY
 * (env.SIGN_SPEAK_API_KEY). It is never hard-coded, logged, or sent to
 * the browser; live sessions get a short-lived client secret instead.
 *
 * Free-plan adaptations vs the Node server:
 * - Upload cap ~25 MB decoded media (base64 body ~34 MB) instead of
 *   ~50 MB, to stay inside Worker memory/CPU limits. Oversize uploads
 *   get a friendly 413. (The embedded frontend still pre-checks at
 *   50 MB; the Worker limit is the binding one.)
 * - The base64 payload is forwarded by string splicing, not
 *   JSON.parse/JSON.stringify of the whole body, to save CPU time.
 * - Job polling is capped at ~100 s (Node version: 10 min) so a single
 *   request cannot hang; short clips finish in seconds. On timeout the
 *   client gets a 504 suggesting a shorter clip.
 */

const DEFAULT_API_BASE = "https://api.sign-speak.com/v1";
const MAX_BODY_BYTES = 36 * 1024 * 1024; // JSON body incl. base64 overhead
const MAX_BASE64_CHARS = 34_000_000; // ≈ 25 MB decoded media
const POLL_INTERVAL_MS = 3000;
const POLL_TIMEOUT_MS = 100 * 1000;
const TERMINAL = new Set(["completed", "failed", "canceled", "cancelled", "rejected", "error"]);

/* ---------- embedded static files (copies of ../public/*) ---------- */
const STATIC_FILES = {
  "/index.html": { type: "text/html; charset=utf-8", body: "<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>SignMinutes — meetings everyone can follow</title>\n<meta name=\"description\" content=\"ASL signing and speech in one timeline, turned into minutes and action items. Powered by the Sign-Speak API (IRIS 5).\">\n<link rel=\"stylesheet\" href=\"styles.css\">\n</head>\n<body>\n<header>\n  <h1>SignMinutes</h1>\n  <p class=\"tagline\">Meetings everyone can follow. ASL signing and speech land in one timeline, then become minutes.</p>\n  <p id=\"api-status\" role=\"status\">Checking API connection…</p>\n</header>\n\n<main>\n  <section aria-labelledby=\"capture-heading\">\n    <h2 id=\"capture-heading\">1. Capture</h2>\n\n    <div class=\"card\">\n      <h3>Live camera and microphone</h3>\n      <p>Streams your camera to Sign-Speak over WebRTC. Signing becomes English captions; speech is transcribed on the same timeline. Media is processed by the Sign-Speak API.</p>\n      <video id=\"preview\" autoplay muted playsinline aria-label=\"Camera preview\"></video>\n      <p id=\"live-caption\" class=\"caption\" aria-live=\"polite\">Live captions will appear here.</p>\n      <div class=\"row\">\n        <button id=\"btn-live-start\" type=\"button\">Start live session</button>\n        <button id=\"btn-sign-toggle\" type=\"button\" disabled>Start signing</button>\n        <button id=\"btn-live-stop\" type=\"button\" disabled>End session</button>\n      </div>\n      <p id=\"live-status\" role=\"status\"></p>\n    </div>\n\n    <div class=\"card\">\n      <h3>Upload a clip</h3>\n      <p>No camera handy? Upload a sign-language video or a speech recording. Clips up to about 50 MB.</p>\n      <div class=\"row\">\n        <label>Sign video <input id=\"file-sign\" type=\"file\" accept=\"video/*\"></label>\n        <button id=\"btn-upload-sign\" type=\"button\">Translate sign video</button>\n      </div>\n      <div class=\"row\">\n        <label>Speech audio/video <input id=\"file-audio\" type=\"file\" accept=\"audio/*,video/*\"></label>\n        <button id=\"btn-upload-audio\" type=\"button\">Transcribe speech</button>\n      </div>\n      <p id=\"upload-status\" role=\"status\"></p>\n    </div>\n\n    <div class=\"card\">\n      <h3>Add an entry manually</h3>\n      <form id=\"manual-form\">\n        <label>Speaker\n          <select id=\"manual-speaker\">\n            <option>Signer</option>\n            <option>Speaker</option>\n          </select>\n        </label>\n        <label>Text <input id=\"manual-text\" type=\"text\" required autocomplete=\"off\" placeholder=\"e.g. Alex will send the draft by Friday\"></label>\n        <button type=\"submit\">Add to timeline</button>\n      </form>\n      <div class=\"row\">\n        <button id=\"btn-sample\" type=\"button\">Load sample meeting (demo data)</button>\n        <button id=\"btn-clear\" type=\"button\">Clear timeline</button>\n      </div>\n    </div>\n  </section>\n\n  <section aria-labelledby=\"timeline-heading\">\n    <h2 id=\"timeline-heading\">2. Timeline</h2>\n    <p id=\"sample-banner\" class=\"banner\" hidden>Sample meeting loaded. This is demonstration data, not API output.</p>\n    <ol id=\"timeline\" aria-live=\"polite\"></ol>\n    <p id=\"timeline-empty\">Nothing yet. Start a live session, upload a clip, add an entry, or load the sample meeting.</p>\n  </section>\n\n  <section aria-labelledby=\"minutes-heading\">\n    <h2 id=\"minutes-heading\">3. Minutes</h2>\n    <div class=\"row\">\n      <button id=\"btn-minutes\" type=\"button\">Generate minutes</button>\n      <button id=\"btn-export\" type=\"button\" disabled>Download Markdown</button>\n    </div>\n    <div id=\"minutes-output\" aria-live=\"polite\"></div>\n  </section>\n</main>\n\n<footer>\n  <p>Privacy: live and uploaded media is sent to the Sign-Speak API for recognition. The timeline is stored only in this browser (localStorage). Only use recordings of people who agreed to be recorded.</p>\n  <p>Built for the Sign-Speak IRIS 5 hackathon. Transcription by the Sign-Speak API.</p>\n</footer>\n\n<script src=\"minutes.js\"></script>\n<script src=\"app.js\"></script>\n</body>\n</html>\n" },
  "/app.js": { type: "text/javascript; charset=utf-8", body: "\"use strict\";\nconst $ = (id) => document.getElementById(id);\nconst STORAGE_KEY = \"signminutes.timeline.v1\";\n\nlet entries = [];\nlet isSample = false;\nlet lastMinutesMarkdown = \"\";\n\nconst SAMPLE = [\n  { speaker: \"Signer\", text: \"Thanks everyone. Today we decide the launch date and who owns the demo video.\", source: \"sample\" },\n  { speaker: \"Speaker\", text: \"We agreed to launch on January 20 with the upload mode first, because judges may not have a camera.\", source: \"sample\" },\n  { speaker: \"Signer\", text: \"Decision: captions stay large by default and status is never shown by color alone.\", source: \"sample\" },\n  { speaker: \"Speaker\", text: \"Alex will prepare the demo script by Friday and share it with the team.\", source: \"sample\" },\n  { speaker: \"Signer\", text: \"Please check the action items after the meeting. Maria needs to confirm the venue by Monday.\", source: \"sample\" },\n];\n\nfunction save() {\n  try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ entries, isSample })); } catch { /* storage full/blocked */ }\n}\nfunction load() {\n  try {\n    const raw = localStorage.getItem(STORAGE_KEY);\n    if (!raw) return;\n    const parsed = JSON.parse(raw);\n    entries = Array.isArray(parsed.entries) ? parsed.entries : [];\n    isSample = Boolean(parsed.isSample);\n  } catch { entries = []; }\n}\n\nfunction render() {\n  const list = $(\"timeline\");\n  list.innerHTML = \"\";\n  for (const e of entries) {\n    const li = document.createElement(\"li\");\n    li.className = e.speaker === \"Signer\" ? \"signer\" : \"speaker\";\n    const time = e.time ? new Date(e.time).toLocaleTimeString([], { hour: \"2-digit\", minute: \"2-digit\" }) : \"\";\n    li.innerHTML = `<span class=\"who\"></span> <span class=\"meta\"></span><br><span class=\"text\"></span>`;\n    li.querySelector(\".who\").textContent = e.speaker;\n    li.querySelector(\".meta\").textContent = [time, e.source].filter(Boolean).join(\" · \");\n    li.querySelector(\".text\").textContent = e.text;\n    list.appendChild(li);\n  }\n  $(\"timeline-empty\").hidden = entries.length > 0;\n  $(\"sample-banner\").hidden = !isSample;\n  save();\n}\n\nfunction addEntry(speaker, text, source) {\n  const clean = String(text || \"\").trim();\n  if (!clean) return;\n  entries.push({ speaker, text: clean, source, time: new Date().toISOString() });\n  render();\n}\n\nasync function checkHealth() {\n  try {\n    const r = await fetch(\"/api/health\");\n    const j = await r.json();\n    $(\"api-status\").textContent = j.apiKeyConfigured\n      ? \"Status: API key configured on the server. Live and upload modes are available.\"\n      : \"Status: no API key on the server yet. Sample meeting, manual entry, minutes and export still work.\";\n  } catch {\n    $(\"api-status\").textContent = \"Status: could not reach the SignMinutes server.\";\n  }\n}\n\n/* ---------- Upload mode ---------- */\nfunction fileToBase64(file) {\n  return new Promise((resolve, reject) => {\n    const reader = new FileReader();\n    reader.onload = () => resolve(String(reader.result).split(\",\")[1] || \"\");\n    reader.onerror = reject;\n    reader.readAsDataURL(file);\n  });\n}\n\nasync function upload(kind) {\n  const input = kind === \"sign\" ? $(\"file-sign\") : $(\"file-audio\");\n  const status = $(\"upload-status\");\n  const file = input.files && input.files[0];\n  if (!file) { status.textContent = \"Choose a file first.\"; return; }\n  if (file.size > 50 * 1024 * 1024) { status.textContent = \"File is over about 50 MB. Please use a shorter clip.\"; return; }\n  status.textContent = `Uploading ${file.name} and waiting for Sign-Speak… this can take a minute.`;\n  try {\n    const data = await fileToBase64(file);\n    const r = await fetch(kind === \"sign\" ? \"/api/sign-translations\" : \"/api/audio-transcriptions\", {\n      method: \"POST\",\n      headers: { \"Content-Type\": \"application/json\" },\n      body: JSON.stringify({ data, mimeType: file.type || (kind === \"sign\" ? \"video/mp4\" : \"audio/mpeg\") }),\n    });\n    const j = await r.json();\n    if (!r.ok) throw new Error(j.message || `HTTP ${r.status}`);\n    if (j.status !== \"completed\") throw new Error(`Job ended with status: ${j.status}`);\n    const speaker = kind === \"sign\" ? \"Signer\" : \"Speaker\";\n    if (j.segments && j.segments.length) j.segments.forEach((s) => addEntry(speaker, s.text, kind === \"sign\" ? \"sign-upload\" : \"speech-upload\"));\n    else addEntry(speaker, j.text, kind === \"sign\" ? \"sign-upload\" : \"speech-upload\");\n    status.textContent = \"Done. Result added to the timeline.\";\n  } catch (err) {\n    status.textContent = `Upload failed: ${err.message}`;\n  }\n}\n\n/* ---------- Live WebRTC session ----------\n   Flow per https://docs.sign-speak.com/guides/realtime :\n   server mints a client secret -> browser posts SDP offer to\n   POST /realtime/calls -> events arrive on the \"sign-speak-events\"\n   data channel -> slr.start / slr.stop bracket each utterance.\n   Exact SDP body/answer wrapping is parsed defensively and must be\n   verified against a live session once an API key exists. */\nlet pc = null, dc = null, mediaStream = null, callUrl = null, clientSecret = null;\nlet signing = false, eventSeq = 0;\n\nfunction liveStatus(msg) { $(\"live-status\").textContent = msg; }\nfunction sendEvent(type, extra) {\n  if (dc && dc.readyState === \"open\") {\n    dc.send(JSON.stringify({ type, event_id: `evt-${++eventSeq}`, ...(extra || {}) }));\n  }\n}\n\nasync function startLive() {\n  liveStatus(\"Requesting a live session…\");\n  try {\n    const r = await fetch(\"/api/realtime/client-secret\", { method: \"POST\" });\n    const j = await r.json();\n    if (!r.ok) throw new Error(j.message || `HTTP ${r.status}`);\n    clientSecret = j.clientSecret;\n\n    mediaStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });\n    $(\"preview\").srcObject = mediaStream;\n\n    pc = new RTCPeerConnection({ iceServers: j.iceServers || [] });\n    // Docs: the offer needs an audio section before the video section.\n    const audioTrack = mediaStream.getAudioTracks()[0];\n    const videoTrack = mediaStream.getVideoTracks()[0];\n    if (audioTrack) pc.addTrack(audioTrack, mediaStream); else pc.addTransceiver(\"audio\");\n    if (videoTrack) pc.addTrack(videoTrack, mediaStream);\n    dc = pc.createDataChannel(\"sign-speak-events\");\n    dc.onmessage = onRealtimeEvent;\n    dc.onopen = () => liveStatus(\"Connected. Waiting for admission…\");\n\n    const offer = await pc.createOffer();\n    await pc.setLocalDescription(offer);\n    await waitIceComplete(pc);\n\n    const callRes = await fetch(j.callsUrl, {\n      method: \"POST\",\n      headers: { Authorization: `Bearer ${clientSecret}`, \"Content-Type\": \"application/sdp\" },\n      body: pc.localDescription.sdp,\n    });\n    if (!callRes.ok) throw new Error(`Opening the call returned HTTP ${callRes.status}.`);\n    callUrl = callRes.headers.get(\"Location\");\n    const answerText = await callRes.text();\n    let answerSdp = answerText;\n    try { const parsed = JSON.parse(answerText); answerSdp = parsed.sdp || (parsed.answer && parsed.answer.sdp) || answerText; } catch { /* raw SDP */ }\n    await pc.setRemoteDescription({ type: \"answer\", sdp: answerSdp });\n\n    $(\"btn-live-start\").disabled = true;\n    $(\"btn-live-stop\").disabled = false;\n    liveStatus(\"Call open. Waiting for session.admitted…\");\n  } catch (err) {\n    liveStatus(`Could not start live session: ${err.message}`);\n    stopLive(false);\n  }\n}\n\nfunction waitIceComplete(peer) {\n  if (peer.iceGatheringState === \"complete\") return Promise.resolve();\n  return new Promise((resolve) => {\n    const check = () => { if (peer.iceGatheringState === \"complete\") { peer.removeEventListener(\"icegatheringstatechange\", check); resolve(); } };\n    peer.addEventListener(\"icegatheringstatechange\", check);\n    setTimeout(resolve, 5000); // do not hang forever on gathering\n  });\n}\n\nfunction onRealtimeEvent(event) {\n  let msg;\n  try { msg = JSON.parse(event.data); } catch { return; }\n  const text = msg.text || (msg.transcript && msg.transcript.text) || \"\";\n  switch (msg.type) {\n    case \"session.waiting\":\n      liveStatus(`In the waiting room${msg.queue_position ? `, position ${msg.queue_position}` : \"\"}.`);\n      break;\n    case \"session.admitted\":\n      liveStatus(\"Admitted. Press “Start signing”, sign, then press “Stop signing”. Speech is transcribed automatically.\");\n      $(\"btn-sign-toggle\").disabled = false;\n      break;\n    case \"slr.transcript.delta\":\n      if (text) $(\"live-caption\").textContent = text;\n      break;\n    case \"slr.transcript.done\":\n      if (text) { addEntry(\"Signer\", text, \"live-sign\"); $(\"live-caption\").textContent = text; }\n      break;\n    case \"asr.transcript.done\":\n      if (text) addEntry(\"Speaker\", text, \"live-speech\");\n      break;\n    case \"error\":\n      liveStatus(`Session error: ${msg.message || msg.code || \"unknown\"}`);\n      break;\n    case \"session.ended\":\n      liveStatus(`Session ended (${msg.reason || \"closed\"}).`);\n      stopLive(false);\n      break;\n  }\n}\n\nasync function stopLive(hangUp = true) {\n  if (hangUp && callUrl && clientSecret) {\n    try {\n      await fetch(callUrl.startsWith(\"http\") ? callUrl : `https://api.sign-speak.com${callUrl}`, {\n        method: \"DELETE\",\n        headers: { Authorization: `Bearer ${clientSecret}` },\n      });\n    } catch { /* closing the peer connection also ends the session */ }\n  }\n  if (dc) dc.close();\n  if (pc) pc.close();\n  if (mediaStream) mediaStream.getTracks().forEach((t) => t.stop());\n  pc = dc = mediaStream = callUrl = clientSecret = null;\n  signing = false;\n  $(\"btn-live-start\").disabled = false;\n  $(\"btn-live-stop\").disabled = true;\n  $(\"btn-sign-toggle\").disabled = true;\n  $(\"btn-sign-toggle\").textContent = \"Start signing\";\n}\n\n/* ---------- Minutes ---------- */\nfunction generateMinutes() {\n  const minutes = window.SignMinutes.buildMinutes(entries, {\n    title: \"SignMinutes meeting minutes\",\n    isSample,\n  });\n  lastMinutesMarkdown = window.SignMinutes.minutesToMarkdown(minutes);\n  const out = $(\"minutes-output\");\n  const esc = (s) => s.replace(/[&<>\"]/g, (c) => ({ \"&\": \"&amp;\", \"<\": \"&lt;\", \">\": \"&gt;\", '\"': \"&quot;\" }[c]));\n  const list = (items, renderItem, empty) =>\n    items.length ? `<ul>${items.map(renderItem).join(\"\")}</ul>` : `<p>${empty}</p>`;\n  out.innerHTML =\n    (isSample ? `<p class=\"banner\">Sample meeting data for demonstration. Not API output.</p>` : \"\") +\n    `<h3>Summary</h3>` + list(minutes.summary, (s) => `<li><strong>${esc(s.speaker)}:</strong> ${esc(s.text)}</li>`, \"No summary lines extracted.\") +\n    `<h3>Decisions</h3>` + list(minutes.decisions, (d) => `<li>${esc(d.text)} <em>(${esc(d.speaker)})</em></li>`, \"No decisions detected.\") +\n    `<h3>Action items</h3>` + list(minutes.actions, (a) =>\n      `<li>${esc(a.text)}${a.owner ? ` — owner: <strong>${esc(a.owner)}</strong>` : \"\"}${a.due ? ` — due: <strong>${esc(a.due)}</strong>` : \"\"}</li>`,\n      \"No action items detected.\");\n  $(\"btn-export\").disabled = false;\n}\n\nfunction exportMarkdown() {\n  const blob = new Blob([lastMinutesMarkdown], { type: \"text/markdown\" });\n  const a = document.createElement(\"a\");\n  a.href = URL.createObjectURL(blob);\n  a.download = `signminutes-${new Date().toISOString().slice(0, 10)}.md`;\n  a.click();\n  URL.revokeObjectURL(a.href);\n}\n\n/* ---------- Wire up ---------- */\n$(\"btn-upload-sign\").addEventListener(\"click\", () => upload(\"sign\"));\n$(\"btn-upload-audio\").addEventListener(\"click\", () => upload(\"audio\"));\n$(\"btn-live-start\").addEventListener(\"click\", startLive);\n$(\"btn-live-stop\").addEventListener(\"click\", () => { stopLive(true); liveStatus(\"Session ended.\"); });\n$(\"btn-sign-toggle\").addEventListener(\"click\", () => {\n  signing = !signing;\n  sendEvent(signing ? \"slr.start\" : \"slr.stop\");\n  $(\"btn-sign-toggle\").textContent = signing ? \"Stop signing\" : \"Start signing\";\n  liveStatus(signing ? \"Recognizing signing…\" : \"Finishing utterance…\");\n});\n$(\"manual-form\").addEventListener(\"submit\", (e) => {\n  e.preventDefault();\n  addEntry($(\"manual-speaker\").value, $(\"manual-text\").value, \"manual\");\n  $(\"manual-text\").value = \"\";\n});\n$(\"btn-sample\").addEventListener(\"click\", () => {\n  entries = SAMPLE.map((s) => ({ ...s, time: new Date().toISOString() }));\n  isSample = true;\n  render();\n});\n$(\"btn-clear\").addEventListener(\"click\", () => { entries = []; isSample = false; render(); });\n$(\"btn-minutes\").addEventListener(\"click\", generateMinutes);\n$(\"btn-export\").addEventListener(\"click\", exportMarkdown);\n\nload();\nrender();\ncheckHealth();\n" },
  "/minutes.js": { type: "text/javascript; charset=utf-8", body: "\"use strict\";\n/**\n * Rule-based minutes extraction. No model calls, no invented content:\n * every line in the output comes from a timeline entry.\n * Works in the browser (window.SignMinutes) and in Node tests.\n */\n(function (global) {\n  const DECISION_RE = /\\b(decided|decision|agreed|agreement|we will go with|let'?s go with|approved|final call)\\b/i;\n  const ACTION_RE = /\\b(action item|todo|to-do|follow up|please|need(s)? to|has to|have to|will (send|prepare|write|book|check|review|update|draft|share|confirm|schedule|fix|test|deploy|record|upload|contact|ask))\\b/i;\n  const OWNER_PATTERNS = [\n    /\\bassigned to ([A-Z][a-z]+)/,\n    /@([A-Za-z][\\w-]*)/,\n    /^([A-Z][a-z]+) (?:will|to|please)\\b/,\n    /\\b([A-Z][a-z]+) will\\b/,\n  ];\n  const DUE_RE = /\\bby ((?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*|tomorrow|next week|end of (?:day|week)|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* \\d{1,2}|\\d{4}-\\d{2}-\\d{2}|\\d{1,2}:\\d{2}\\s?(?:am|pm)?)/i;\n\n  function extractOwner(text) {\n    for (const re of OWNER_PATTERNS) {\n      const m = text.match(re);\n      if (m) return m[1];\n    }\n    return null;\n  }\n  function extractDue(text) {\n    const m = text.match(DUE_RE);\n    return m ? m[1] : null;\n  }\n\n  function buildMinutes(entries, meta) {\n    const clean = (entries || []).filter((e) => e && String(e.text || \"\").trim());\n    const decisions = [];\n    const actions = [];\n    for (const e of clean) {\n      const text = String(e.text).trim();\n      if (DECISION_RE.test(text)) decisions.push({ speaker: e.speaker, text });\n      if (ACTION_RE.test(text)) {\n        actions.push({ speaker: e.speaker, text, owner: extractOwner(text), due: extractDue(text) });\n      }\n    }\n    // Extractive summary: the longest substantive entries, in order.\n    const summary = clean\n      .filter((e) => String(e.text).trim().length >= 40)\n      .slice()\n      .sort((a, b) => String(b.text).length - String(a.text).length)\n      .slice(0, 3)\n      .sort((a, b) => clean.indexOf(a) - clean.indexOf(b))\n      .map((e) => ({ speaker: e.speaker, text: String(e.text).trim() }));\n    return {\n      title: (meta && meta.title) || \"Meeting minutes\",\n      date: (meta && meta.date) || new Date().toISOString().slice(0, 10),\n      isSample: Boolean(meta && meta.isSample),\n      entryCount: clean.length,\n      summary,\n      decisions,\n      actions,\n      transcript: clean.map((e) => ({\n        speaker: e.speaker,\n        time: e.time || null,\n        text: String(e.text).trim(),\n        source: e.source || \"manual\",\n      })),\n    };\n  }\n\n  function fmtTime(iso) {\n    if (!iso) return \"\";\n    const d = new Date(iso);\n    return Number.isNaN(d.getTime()) ? \"\" : d.toLocaleTimeString([], { hour: \"2-digit\", minute: \"2-digit\" });\n  }\n\n  function minutesToMarkdown(m) {\n    const lines = [`# ${m.title}`, \"\", `Date: ${m.date}`];\n    if (m.isSample) lines.push(\"\", \"> Sample meeting data for demonstration. Not API output.\");\n    lines.push(\"\", \"## Summary\", \"\");\n    if (m.summary.length) m.summary.forEach((s) => lines.push(`- **${s.speaker}:** ${s.text}`));\n    else lines.push(\"- (No summary lines extracted.)\");\n    lines.push(\"\", \"## Decisions\", \"\");\n    if (m.decisions.length) m.decisions.forEach((d) => lines.push(`- ${d.text} _(${d.speaker})_`));\n    else lines.push(\"- (No decisions detected.)\");\n    lines.push(\"\", \"## Action items\", \"\");\n    if (m.actions.length) {\n      m.actions.forEach((a) => {\n        const bits = [];\n        if (a.owner) bits.push(`owner: ${a.owner}`);\n        if (a.due) bits.push(`due: ${a.due}`);\n        lines.push(`- [ ] ${a.text}${bits.length ? ` (${bits.join(\", \")})` : \"\"}`);\n      });\n    } else lines.push(\"- (No action items detected.)\");\n    lines.push(\"\", \"## Transcript\", \"\");\n    m.transcript.forEach((t) => {\n      const time = fmtTime(t.time);\n      lines.push(`- ${time ? `[${time}] ` : \"\"}**${t.speaker}:** ${t.text}`);\n    });\n    lines.push(\"\", \"---\", \"Generated by SignMinutes. Sign and speech transcription by the Sign-Speak API (IRIS 5).\");\n    return lines.join(\"\\n\") + \"\\n\";\n  }\n\n  const api = { buildMinutes, minutesToMarkdown, extractOwner, extractDue };\n  if (typeof module !== \"undefined\" && module.exports) module.exports = api;\n  global.SignMinutes = api;\n})(typeof window !== \"undefined\" ? window : globalThis);\n" },
  "/styles.css": { type: "text/css; charset=utf-8", body: ":root {\n  --bg: #0b0f14;\n  --surface: #151d27;\n  --text: #f4f7fa;\n  --muted: #b9c6d4;\n  --accent: #ffd166;\n  --accent-text: #1a1405;\n  --border: #3a4a5c;\n  --focus: #7dd3fc;\n}\n* { box-sizing: border-box; }\nbody {\n  margin: 0 auto; max-width: 920px; padding: 24px 16px 48px;\n  background: var(--bg); color: var(--text);\n  font: 18px/1.55 system-ui, -apple-system, \"Segoe UI\", sans-serif;\n}\nh1 { font-size: 2.4rem; margin: 0 0 4px; }\nh2 { font-size: 1.5rem; margin: 36px 0 12px; }\nh3 { margin: 0 0 8px; }\n.tagline { color: var(--muted); margin: 0 0 8px; }\n.card {\n  background: var(--surface); border: 1px solid var(--border);\n  border-radius: 12px; padding: 18px; margin: 14px 0;\n}\n.row { display: flex; flex-wrap: wrap; gap: 12px; align-items: end; margin: 12px 0; }\nbutton {\n  background: var(--accent); color: var(--accent-text); border: 0;\n  border-radius: 8px; padding: 12px 18px; font-size: 1rem; font-weight: 650;\n  cursor: pointer; min-height: 48px;\n}\nbutton:disabled { background: #44536a; color: #cbd5e1; cursor: not-allowed; }\nbutton:focus-visible, input:focus-visible, select:focus-visible {\n  outline: 3px solid var(--focus); outline-offset: 2px;\n}\ninput, select {\n  background: #0e151f; color: var(--text); border: 1px solid var(--border);\n  border-radius: 8px; padding: 10px; font-size: 1rem; min-height: 48px;\n}\nlabel { display: grid; gap: 6px; font-weight: 600; }\n#manual-form { display: flex; flex-wrap: wrap; gap: 12px; align-items: end; }\n#manual-text { min-width: min(420px, 80vw); }\nvideo { width: 100%; max-height: 360px; background: #000; border-radius: 10px; }\n.caption {\n  font-size: 1.6rem; font-weight: 650; min-height: 2.4em;\n  background: #000; border: 2px solid var(--accent); border-radius: 10px; padding: 14px;\n}\n.banner {\n  border: 2px dashed var(--accent); border-radius: 10px; padding: 10px 14px; font-weight: 650;\n}\n#timeline { list-style: none; padding: 0; }\n#timeline li {\n  background: var(--surface); border: 1px solid var(--border); border-left: 6px solid var(--muted);\n  border-radius: 10px; padding: 12px 14px; margin: 10px 0; font-size: 1.15rem;\n}\n#timeline li.signer { border-left-color: var(--accent); }\n#timeline .who { font-weight: 750; }\n#timeline .meta { color: var(--muted); font-size: 0.9rem; }\n#minutes-output { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 6px 18px; }\n#minutes-output:empty { display: none; }\nfooter { color: var(--muted); margin-top: 40px; font-size: 0.95rem; }\n[role=\"status\"] { min-height: 1.4em; }\n" },
};

/* ---------- helpers ---------- */
function json(status, obj) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function apiBase(env) {
  return String(env.SIGN_SPEAK_API_BASE || DEFAULT_API_BASE).replace(/\/$/, "");
}

function requireKey(env) {
  if (env.SIGN_SPEAK_API_KEY) return null;
  return json(503, {
    error: "api_key_not_configured",
    message: "SIGN_SPEAK_API_KEY is not set on the server. Sample meeting and manual entry still work.",
  });
}

async function upstream(env, method, urlPath, bodyText) {
  const url = urlPath.startsWith("http") ? urlPath : apiBase(env) + urlPath;
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${env.SIGN_SPEAK_API_KEY}`,
      ...(bodyText ? { "Content-Type": "application/json" } : {}),
    },
    body: bodyText || undefined,
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { /* keep raw text out of logs */ }
  return { status: res.status, json: parsed, location: res.headers.get("location") };
}

function normalizeResult(job) {
  const segments = Array.isArray(job && job.segments)
    ? job.segments.map((s) => ({
        start: typeof s.start === "number" ? s.start : (s.start_seconds ?? null),
        end: typeof s.end === "number" ? s.end : (s.end_seconds ?? null),
        text: String(s.text || "").trim(),
      })).filter((s) => s.text)
    : [];
  return {
    status: (job && job.status) || "unknown",
    text: (job && typeof job.text === "string" && job.text.trim()) ||
      segments.map((s) => s.text).join(" "),
    segments,
    error: (job && job.error) || null,
  };
}

/** Create a background job, then poll its Location URL until it finishes. */
async function runJob(env, endpoint, payloadText) {
  const created = await upstream(env, "POST", endpoint, payloadText);
  if (created.status >= 400) {
    return json(created.status, {
      error: "upstream_error",
      message: `Sign-Speak returned HTTP ${created.status}.`,
      upstream: created.json,
    });
  }
  let job = created.json || {};
  // Docs: 202 with status queued and a Location header pointing at the job.
  // Fall back to /{endpoint}/{id} if only an id came back.
  let pollUrl = created.location;
  if (!pollUrl && job.id) pollUrl = `${endpoint}/${encodeURIComponent(job.id)}`;
  if (pollUrl && pollUrl.startsWith("http")) {
    // Only ever send the secret key to the Sign-Speak API host.
    let host = "";
    try { host = new URL(pollUrl).hostname; } catch { /* invalid */ }
    if (host !== new URL(apiBase(env)).hostname) {
      return json(502, { error: "upstream_error", message: "Unexpected job polling URL from Sign-Speak." });
    }
  } else if (pollUrl && pollUrl.startsWith("/v1")) {
    pollUrl = pollUrl.replace(/^\/v1/, "");
  }
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  while (!TERMINAL.has(String(job.status || "").toLowerCase()) && pollUrl && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    const polled = await upstream(env, "GET", pollUrl);
    if (polled.status >= 400) {
      return json(polled.status, {
        error: "upstream_error",
        message: `Polling the job returned HTTP ${polled.status}.`,
        upstream: polled.json,
      });
    }
    job = polled.json || job;
  }
  if (!TERMINAL.has(String(job.status || "").toLowerCase())) {
    return json(504, {
      error: "job_timeout",
      message: "Job did not finish within about 100 seconds. Please try a shorter clip.",
      job: normalizeResult(job),
    });
  }
  return json(200, normalizeResult(job));
}

/**
 * Extract { data, mimeType, model } from the JSON request body without
 * JSON.parse-ing tens of MB of base64 (Workers free CPU budget).
 * Returns { data, mimeType, model } or { error: Response }.
 */
async function readMediaBody(request) {
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > MAX_BODY_BYTES) {
    return { error: json(413, { error: "too_large", message: "Clip is too large for this deployment. Please keep clips under about 25 MB." }) };
  }
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) {
    return { error: json(413, { error: "too_large", message: "Clip is too large for this deployment. Please keep clips under about 25 MB." }) };
  }
  const dataMatch = /"data"\s*:\s*"/.exec(text);
  if (!dataMatch) {
    return { error: json(400, { error: "missing_input", message: "Send { data: <base64>, mimeType }." }) };
  }
  const start = dataMatch.index + dataMatch[0].length;
  const end = text.indexOf('"', start);
  if (end === -1) {
    return { error: json(400, { error: "bad_request", message: "Request body must be JSON." }) };
  }
  const data = text.slice(start, end);
  if (!data) {
    return { error: json(400, { error: "missing_input", message: "Send { data: <base64>, mimeType }." }) };
  }
  if (data.length > MAX_BASE64_CHARS) {
    return { error: json(413, { error: "too_large", message: "Clip is too large for this deployment. Please keep clips under about 25 MB." }) };
  }
  if (!/^[A-Za-z0-9+/=]+$/.test(data)) {
    return { error: json(400, { error: "bad_request", message: "data must be base64." }) };
  }
  const mimeMatch = /"mimeType"\s*:\s*"([^"]*)"/.exec(text);
  const modelMatch = /"model"\s*:\s*"([^"]*)"/.exec(text);
  return {
    data,
    mimeType: (mimeMatch && mimeMatch[1]) || "video/mp4",
    model: (modelMatch && modelMatch[1]) || "",
  };
}

/** Build the upstream payload by splicing; base64 needs no JSON escaping. */
function jobPayload(media, model, extra) {
  return `{"model":${JSON.stringify(model)},"input":{"data":"${media.data}","mime_type":${JSON.stringify(media.mimeType)}}${extra}}`;
}

/* ---------- routes ---------- */
async function handleApi(request, env, pathname) {
  const key = `${request.method} ${pathname}`;

  if (key === "GET /api/health" || key === "HEAD /api/health") {
    return json(200, { ok: true, apiKeyConfigured: Boolean(env.SIGN_SPEAK_API_KEY) });
  }

  if (key === "GET /api/models") {
    const noKey = requireKey(env);
    if (noKey) return noKey;
    const r = await upstream(env, "GET", "/models");
    return json(r.status, r.json || { error: "upstream_error" });
  }

  if (key === "POST /api/sign-translations" || key === "POST /api/audio-transcriptions") {
    const noKey = requireKey(env);
    if (noKey) return noKey;
    const media = await readMediaBody(request);
    if (media.error) return media.error;
    if (pathname === "/api/sign-translations") {
      return runJob(env, "/sign/translations",
        jobPayload(media, media.model || "iris.5.glance", `,"sign_language":"ase","language":"en"`));
    }
    return runJob(env, "/audio/transcriptions",
      jobPayload(media, media.model || "asr.1", `,"language":"en"`));
  }

  // Mint a one-session client secret; the browser then talks WebRTC
  // directly to Sign-Speak. The secret key never leaves this Worker.
  if (key === "POST /api/realtime/client-secret") {
    const noKey = requireKey(env);
    if (noKey) return noKey;
    const r = await upstream(env, "POST", "/realtime/client_secrets", JSON.stringify({
      expires_after_seconds: 180,
      session: {
        modalities: ["slr", "asr"],
        slr: { model: "iris.5.glance" },
        asr: { model: "asr.1" },
      },
    }));
    if (r.status >= 400 || !r.json) {
      return json(r.status >= 400 ? r.status : 502, {
        error: "upstream_error",
        message: `Minting a client secret returned HTTP ${r.status}.`,
        upstream: r.json,
      });
    }
    const j = r.json;
    // Verified live 2026-12-22: HTTP 201, shape is
    // { id, object, client_secret: { value, expires_at },
    //   ice_servers: [{ urls: [...] }], session: {...} }
    // Note: session.modalities came back as ["slr"] even though ["slr","asr"]
    // was requested (asr model still echoed); live ASR events are untested.
    const cs = j.client_secret;
    const clientSecret =
      (cs && typeof cs === "object" ? cs.value : cs) ||
      j.value || j.secret || (j.clientSecret && j.clientSecret.value) || null;
    if (!clientSecret || typeof clientSecret !== "string") {
      return json(502, { error: "unexpected_response", message: "No client secret field in upstream response.", upstreamKeys: Object.keys(j) });
    }
    return json(200, {
      clientSecret,
      iceServers: j.ice_servers || j.iceServers || [],
      expiresAt: (cs && typeof cs === "object" ? cs.expires_at : null) || j.expires_at || j.expiresAt || null,
      callsUrl: `${apiBase(env)}/realtime/calls`,
    });
  }

  return json(404, { error: "not_found" });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pathname = url.pathname;
    try {
      if (pathname.startsWith("/api/")) return await handleApi(request, env, pathname);
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("Method not allowed", { status: 405 });
      }
      const file = STATIC_FILES[pathname === "/" ? "/index.html" : pathname];
      if (!file) return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain" } });
      return new Response(request.method === "HEAD" ? null : file.body, {
        headers: {
          "Content-Type": file.type,
          "Cache-Control": pathname === "/" || pathname === "/index.html" ? "no-cache" : "public, max-age=3600",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
        },
      });
    } catch (err) {
      // Never log request bodies or credentials.
      console.error(`[${request.method} ${pathname}] ${err && err.message}`);
      return json(500, { error: "server_error", message: "Internal server error." });
    }
  },
};
