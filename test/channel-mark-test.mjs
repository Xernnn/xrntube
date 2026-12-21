// data-xrntube-channels on documentElement: what xrnrule's extension reads (I71).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../content/content.js", import.meta.url), "utf8");

test("content.js marks the page's channels on documentElement", () => {
  assert.match(src, /data-xrntube-channels/);
  assert.match(src, /function markPageChannels/);
  assert.match(src, /markPageChannels\(target\.channels\)/);
  // Caps match xrnrule's heartbeat protocol: ≤8 keys, ≤64 chars each.
  assert.match(src, /keys\.length >= 8/);
  assert.match(src, /key\.length > 64/);
});
