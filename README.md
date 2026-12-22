# SignMinutes

Meetings everyone can follow. A Deaf signer signs in ASL, hearing colleagues speak, and both land in **one timeline** — then SignMinutes turns the meeting into a summary, decisions, and action items you can download as Markdown.

Built for the [Sign-Speak IRIS 5 hackathon](https://www.sign-speak.com/hackathon). Sign and speech transcription use the Sign-Speak API.

## What it does

- **Live mode** — camera + microphone over WebRTC. Signing becomes English captions (`slr`), speech is transcribed (`asr`), merged into one timeline labeled Signer / Speaker.
- **Upload mode** — translate a sign-language video or transcribe a speech recording. Works without a camera, which is how judges can try it.
- **Manual entries** — type anything the recognizer missed; it joins the same timeline.
- **One-click minutes** — rule-based extraction of decisions and action items (with owner and due date when stated), plus an extractive summary. No extra model, no invented content: every line comes from the timeline.
- **Markdown export** and local persistence (browser localStorage only).
- **Accessible by default** — large captions, dark high-contrast theme, keyboard reachable, status written in words, never color alone.
- **Sample meeting** — clearly labeled demo data so the minutes flow can be seen without a camera or API key. It is not API output.

## Run it

Zero dependencies. Node.js 18+.

```bash
SIGN_SPEAK_API_KEY=s8k_sk_... node server.js
# open http://localhost:3000
```

Without a key the server still runs: sample meeting, manual entry, minutes, and export work; live/upload return a clear "key not configured" message. `GET /api/health` reports `{ ok, apiKeyConfigured }` (boolean only).

Tests: `npm test`

## How the Sign-Speak API is used

Base URL `https://api.sign-speak.com/v1`, secret key sent as `Authorization: Bearer …` from the server only ([Authentication](https://docs.sign-speak.com/authentication)). The key is read from the `SIGN_SPEAK_API_KEY` environment variable, never logged, never sent to the browser.

| Feature | Endpoint | Notes |
| --- | --- | --- |
| Sign video upload | `POST /sign/translations` | Model `iris.5.glance`, `sign_language: "ase"`, `language: "en"`, inline base64 input `{ data, mime_type }` (docs cap decoded media at 100 MB; UI caps ~50 MB) |
| Speech upload | `POST /audio/transcriptions` | Model `asr.1`, same input shape |
| Job polling | `GET` on the `Location` header URL | Jobs return `202` with `status: queued`; server polls every 3 s until `completed` / `failed` / `canceled`, then returns `text` + timed `segments` ([Quickstart](https://docs.sign-speak.com/quickstart), [Inputs](https://docs.sign-speak.com/guides/inputs)) |
| Live session | `POST /realtime/client_secrets`, then browser `POST /realtime/calls` | Server mints a one-session client secret (`s8k_cs_`) with `modalities: ["slr", "asr"]`; browser streams WebRTC directly to Sign-Speak and exchanges JSON events on the `sign-speak-events` data channel (`slr.start` / `slr.stop`, `slr.transcript.done`, `asr.transcript.done`) ([Real time](https://docs.sign-speak.com/guides/realtime)) |
| Models | `GET /models` | Proxied for inspection |

Docs home: https://docs.sign-speak.com/

### Verified live (2026-12-22, small test calls against the hackathon credit)

- `POST /realtime/client_secrets` → HTTP 201: `{ id, object, client_secret: { value: "s8k_cs_…", expires_at: <epoch seconds> }, ice_servers: [{ urls: [...] }], session }`. The server parses `client_secret.value`. Caveat: `session.modalities` came back as `["slr"]` even though `["slr", "asr"]` was requested (the `asr` model was still echoed), so live speech events remain untested.
- `POST /audio/transcriptions` with `{ model: "asr.1", input: { data: <base64>, mime_type: "audio/wav" }, language: "en" }` → HTTP 202, `Location: /v1/audio/transcriptions/<id>`, `status: "queued"`. Polling the Location URL returned `completed` within ~3 s for a 5.7 s clip, with `text`, `segments: [{ id, start, end, text }]` (seconds), and `usage: { input_seconds }`.
- Still untested: `POST /sign/translations` with a real ASL video (no authorized sample yet), and the WebRTC `POST /realtime/calls` SDP exchange (raw `application/sdp` vs JSON wrapper — both handled in code).

## Privacy

Live and uploaded media is sent to the Sign-Speak API for recognition. The meeting timeline is stored only in the user's browser. Only record people who agreed to be recorded. The server stores nothing.

## Status / what remains

- [x] Frontend, timeline, minutes extraction, Markdown export, sample meeting
- [x] Thin proxy server (key protection, job polling, client-secret minting)
- [x] Create a secret API key in the Sign-Speak portal (verified via `GET /models`, client-secret minting, and an audio transcription job on 2026-12-22)
- [ ] Live test with an authorized ASL sample (sign upload + WebRTC call still untested)
- [ ] Deploy to a free host with HTTPS (WebRTC needs a secure context); keep the judge entry live through 2027-01-05
- [ ] Record the ≤3 minute demo video (screen recording, no face) and upload unlisted to YouTube/Vimeo
- [ ] Submit before 2027-01-01 12:59 Beijing time (internal target: 2026-12-31 morning)

No payment or card is required: the hackathon provides $100 of API credit, and usage stops rather than charges when credit runs out.
