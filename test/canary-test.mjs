import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, rmSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { spawnSync } from "child_process";

// What `node scripts/canary.mjs --install` writes, in pure Node with no
// network: the real script run with a throwaway HOME and a `systemctl` that
// only records what it was asked.
//   - the service finds node through the PATH it was installed with, not the
//     path of the node binary that ran --install: that is a versioned folder
//     (mise's installs/node/26.13.0), and once a newer node replaces it the
//     timer fails to start, weekly, with no notification

const fail = (m) => {
  console.error("FAIL:", m);
  process.exitCode = 1;
};
const ok = (m) => console.log("ok:", m);

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const dir = mkdtempSync(join(tmpdir(), "xt-canary-"));
const home = join(dir, "home");
const bin = join(dir, "bin");
mkdirSync(home);
mkdirSync(bin);
writeFileSync(join(bin, "systemctl"), `#!/bin/sh\necho "$@" >> "${join(dir, "systemctl.log")}"\n`);
chmodSync(join(bin, "systemctl"), 0o755);

try {
  const r = spawnSync(process.execPath, [join(ROOT, "scripts", "canary.mjs"), "--install"], {
    env: { HOME: home, PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin` },
    encoding: "utf8"
  });
  if (r.status !== 0) throw new Error(`--install exited ${r.status}: ${r.stderr}`);

  const unit = readFileSync(join(home, ".config", "systemd", "user", "xrntube-canary.service"), "utf8");
  const exec = (unit.match(/^ExecStart=(.*)$/m) || [])[1] || "";
  if (exec.includes(process.execPath)) fail(`ExecStart names this node binary's own path: ${exec}`);
  else if (!/^\/usr\/bin\/env node /.test(exec)) fail(`ExecStart doesn't find node on the PATH: ${exec}`);
  else ok("the service finds node on the PATH it was installed with");

  if (!unit.includes(`Environment=PATH=${bin}:`)) fail("the service doesn't carry the installing shell's PATH");
  else ok("the service carries the installing shell's PATH");

  if (!exec.endsWith(join(ROOT, "scripts", "canary.mjs"))) fail(`ExecStart doesn't run this checkout's canary: ${exec}`);
  else ok("the service runs this checkout's canary");

  const asked = readFileSync(join(dir, "systemctl.log"), "utf8");
  if (!/--user enable --now xrntube-canary\.timer/.test(asked)) fail(`the timer wasn't enabled: ${asked}`);
  else ok("the timer is enabled");
} catch (e) {
  fail(e.message);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
