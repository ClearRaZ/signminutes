#!/usr/bin/env node
"use strict";
/**
 * SignMinutes server: static frontend + thin proxy for the Sign-Speak API.
 * The secret key lives only in the SIGN_SPEAK_API_KEY environment variable.
 * It is never logged and never sent to the browser. For real-time sessions
 * the browser receives a short-lived client secret instead, per the docs:
 * https://docs.sign-speak.com/guides/realtime
 */
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const PORT = Number(process.env.PORT || 3000);
const API_BASE = (process.env.SIGN_SPEAK_API_BASE || "https://api.sign-speak.com/v1").replace(/\/$/, "");
const API_KEY = process.env.SIGN_SPEAK_API_KEY || "";
const PUBLIC_DIR = path.join(__dirname, "public");
const MAX_BODY_BYTES = 75 * 1024 * 1024; // inline base64 input, docs cap decoded media at 100 MB
const POLL_INTERVAL_MS = 3000;
const POLL_TIMEOUT_MS = 10 * 60 * 1000;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("Request body too large. Keep clips under about 50 MB."), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
      } catch {
        reject(Object.assign(new Error("Request body must be JSON."), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

async function upstream(method, urlPath, body) {
  const res = await fetch(urlPath.startsWith("http") ? urlPath : API_BASE + urlPath, {
    method,
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* keep raw text out of logs */ }
  return { status: res.status, json, location: res.headers.get("location") };
}

function requireKey(res) {
  if (API_KEY) return true;
  sendJson(res, 503, {
    error: "api_key_not_configured",
    message: "SIGN_SPEAK_API_KEY is not set on the server. Sample meeting and manual entry still work.",
  });
  return false;
}

const TERMINAL = new Set(["completed", "failed", "canceled", "cancelled", "rejected", "error"]);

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
async function runJob(res, endpoint, payload) {
  const created = await upstream("POST", endpoint, payload);
  if (created.status >= 400) {
    return sendJson(res, created.status, {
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
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  while (!TERMINAL.has(String(job.status || "").toLowerCase()) && pollUrl && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    const polled = await upstream("GET", pollUrl.startsWith("http") || pollUrl.startsWith("/v1")
      ? pollUrl.replace(/^\/v1/, "")
      : pollUrl);
    if (polled.status >= 400) {
      return sendJson(res, polled.status, {
        error: "upstream_error",
        message: `Polling the job returned HTTP ${polled.status}.`,
        upstream: polled.json,
      });
    }
    job = polled.json || job;
  }
  if (!TERMINAL.has(String(job.status || "").toLowerCase())) {
    return sendJson(res, 504, { error: "job_timeout", message: "Job did not finish within 10 minutes.", job: normalizeResult(job) });
  }
  return sendJson(res, 200, normalizeResult(job));
}

function mediaInput(body) {
  if (!body || typeof body.data !== "string" || !body.data) return null;
  return { data: body.data, mime_type: String(body.mimeType || "video/mp4") };
}

const routes = {
  "GET /api/health": (req, res) =>
    sendJson(res, 200, { ok: true, apiKeyConfigured: Boolean(API_KEY) }),

  "GET /api/models": async (req, res) => {
    if (!requireKey(res)) return;
    const r = await upstream("GET", "/models");
    sendJson(res, r.status, r.json || { error: "upstream_error" });
  },

  "POST /api/sign-translations": async (req, res) => {
    if (!requireKey(res)) return;
    const body = await readJsonBody(req);
    const input = mediaInput(body);
    if (!input) return sendJson(res, 400, { error: "missing_input", message: "Send { data: <base64>, mimeType }." });
    await runJob(res, "/sign/translations", {
      model: body.model || "iris.5.glance",
      input,
      sign_language: "ase",
      language: "en",
    });
  },

  "POST /api/audio-transcriptions": async (req, res) => {
    if (!requireKey(res)) return;
    const body = await readJsonBody(req);
    const input = mediaInput(body);
    if (!input) return sendJson(res, 400, { error: "missing_input", message: "Send { data: <base64>, mimeType }." });
    await runJob(res, "/audio/transcriptions", {
      model: body.model || "asr.1",
      input,
      language: "en",
    });
  },

  // Mint a one-session client secret; the browser then talks WebRTC
  // directly to Sign-Speak. The secret key never leaves this server.
  "POST /api/realtime/client-secret": async (req, res) => {
    if (!requireKey(res)) return;
    const r = await upstream("POST", "/realtime/client_secrets", {
      expires_after_seconds: 180,
      session: {
        modalities: ["slr", "asr"],
        slr: { model: "iris.5.glance" },
        asr: { model: "asr.1" },
      },
    });
    if (r.status >= 400 || !r.json) {
      return sendJson(res, r.status >= 400 ? r.status : 502, {
        error: "upstream_error",
        message: `Minting a client secret returned HTTP ${r.status}.`,
        upstream: r.json,
      });
    }
    const j = r.json;
    // Verified live 2026-12-22: HTTP 201, shape is
    // { id, object, client_secret: { value: "s8k_cs_…", expires_at: <epoch s> },
    //   ice_servers: [{ urls: [...] }], session: {...} }
    // Note: session.modalities came back as ["slr"] even though ["slr","asr"]
    // was requested (asr model still echoed); live ASR events are untested.
    const cs = j.client_secret;
    const clientSecret =
      (cs && typeof cs === "object" ? cs.value : cs) ||
      j.value || j.secret || (j.clientSecret && j.clientSecret.value) || null;
    if (!clientSecret || typeof clientSecret !== "string") {
      return sendJson(res, 502, { error: "unexpected_response", message: "No client secret field in upstream response.", upstreamKeys: Object.keys(j) });
    }
    sendJson(res, 200, {
      clientSecret,
      iceServers: j.ice_servers || j.iceServers || [],
      expiresAt: (cs && typeof cs === "object" ? cs.expires_at : null) || j.expires_at || j.expiresAt || null,
      callsUrl: `${API_BASE}/realtime/calls`,
    });
  },
};

function serveStatic(req, res, pathname) {
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const filePath = path.join(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR) || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    return res.end("Not found");
  }
  res.writeHead(200, {
    "Content-Type": MIME[path.extname(filePath)] || "application/octet-stream",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
  fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const key = `${req.method} ${url.pathname}`;
  try {
    if (routes[key]) return await routes[key](req, res);
    if (url.pathname.startsWith("/api/")) return sendJson(res, 404, { error: "not_found" });
    if (req.method !== "GET") { res.writeHead(405); return res.end(); }
    return serveStatic(req, res, url.pathname);
  } catch (err) {
    // Never log request bodies or credentials.
    console.error(`[${key}] ${err.message}`);
    if (!res.headersSent) sendJson(res, err.status || 500, { error: "server_error", message: err.message });
  }
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`SignMinutes listening on http://localhost:${PORT} (API key configured: ${Boolean(API_KEY)})`);
  });
}
module.exports = { server, normalizeResult };
