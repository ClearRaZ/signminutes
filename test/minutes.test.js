"use strict";
const assert = require("node:assert");
const { buildMinutes, minutesToMarkdown } = require("../public/minutes.js");
const { normalizeResult } = require("../server.js");

const entries = [
  { speaker: "Signer", text: "Thanks everyone. Today we decide the launch date and who owns the demo video.", source: "sample" },
  { speaker: "Speaker", text: "We agreed to launch on January 20 with the upload mode first, because judges may not have a camera.", source: "sample" },
  { speaker: "Signer", text: "Decision: captions stay large by default and status is never shown by color alone.", source: "sample" },
  { speaker: "Speaker", text: "Alex will prepare the demo script by Friday and share it with the team.", source: "sample" },
  { speaker: "Signer", text: "Please check the action items after the meeting. Maria needs to confirm the venue by Monday.", source: "sample" },
];

const m = buildMinutes(entries, { title: "Test minutes", date: "2026-12-21", isSample: true });
assert.strictEqual(m.entryCount, 5);
assert.ok(m.decisions.length >= 2, `expected >=2 decisions, got ${m.decisions.length}`);
assert.ok(m.actions.length >= 2, `expected >=2 actions, got ${m.actions.length}`);
const alex = m.actions.find((a) => a.text.includes("Alex"));
assert.strictEqual(alex.owner, "Alex");
assert.strictEqual(alex.due, "Friday");
assert.ok(m.summary.length >= 1 && m.summary.length <= 3);

const md = minutesToMarkdown(m);
assert.ok(md.startsWith("# Test minutes"));
assert.ok(md.includes("Sample meeting data"));
assert.ok(md.includes("## Decisions"));
assert.ok(md.includes("- [ ] Alex will prepare"));
assert.ok(md.includes("owner: Alex"));
assert.ok(md.includes("**Signer:**"));

const empty = buildMinutes([], {});
assert.strictEqual(empty.entryCount, 0);
assert.ok(minutesToMarkdown(empty).includes("No decisions detected"));

const normalized = normalizeResult({
  status: "completed",
  segments: [
    { start: 0, end: 1.5, text: "Hello" },
    { start_seconds: 1.5, end_seconds: 3, text: "everyone" },
    { start: 3, end: 3.2, text: "  " },
  ],
});
assert.strictEqual(normalized.text, "Hello everyone");
assert.strictEqual(normalized.segments.length, 2);

console.log("All SignMinutes tests passed.");
