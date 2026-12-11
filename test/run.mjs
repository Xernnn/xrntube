// Runs every test/*-test.mjs in a child process, in series, and reports a
// summary. Each test prints `ok:` / `FAIL:` lines and exits non-zero on any
// failure (that's the whole contract — see test/README.md).
import { readdirSync, rmSync } from "fs";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";
import { dirname, join } from "path";

const dir = dirname(fileURLToPath(import.meta.url));
const only = process.argv.slice(2); // optional: names / substrings to filter
const files = readdirSync(dir)
  .filter((f) => f.endsWith("-test.mjs"))
  .filter((f) => !only.length || only.some((o) => f.includes(o)))
  .sort();

if (!files.length) {
  console.error("no matching test files");
  process.exit(1);
}

// A live test that fails is run once more before it counts: YouTube's markup
// and timing vary run to run, and a second clean pass is the difference
// between "flaky" and "broken". The summary still says which needed it.
// RETRY=0 turns that off.
const retries = process.env.RETRY === "0" ? 0 : 1;
const results = [];
for (const f of files) {
  let r;
  let attempt = 0;
  do {
    process.stdout.write(`\n\x1b[1m=== ${f}${attempt ? " (2nd try)" : ""} ===\x1b[0m\n`);
    r = spawnSync("node", [join(dir, f)], { stdio: "inherit", timeout: 5 * 60 * 1000 });
    // The browser profile it made, named after its process: 43 of them a run stayed in /tmp.
    for (const left of readdirSync("/tmp").filter((d) => d.startsWith(`bt-test-${r.pid}-`))) {
      rmSync(join("/tmp", left), { recursive: true, force: true, maxRetries: 3 });
    }
  } while (r.status !== 0 && attempt++ < retries);
  results.push({ f, ok: r.status === 0, retried: attempt > 0, status: r.status, timedOut: r.error?.code === "ETIMEDOUT" });
}

console.log("\n\x1b[1m=== summary ===\x1b[0m");
let failed = 0;
for (const { f, ok, retried, status, timedOut } of results) {
  if (ok) console.log(`  \x1b[32mPASS\x1b[0m  ${f}${retried ? "  (passed on 2nd try)" : ""}`);
  else {
    failed++;
    console.log(`  \x1b[31mFAIL\x1b[0m  ${f}${timedOut ? " (timed out)" : ` (exit ${status})`}`);
  }
}
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
