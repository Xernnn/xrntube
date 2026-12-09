import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, cpSync, existsSync, statSync, rmSync, chmodSync, readdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { execFileSync, spawnSync, spawn } from "child_process";
import { generateKeyPairSync, createPrivateKey, createHash } from "crypto";
import { createServer as createHttpsServer } from "https";
import { request as httpRequest } from "http";
import { inflateRawSync } from "zlib";
import { extensionId, updateManifest, INCLUDE } from "../scripts/crx.mjs";
import { treeRefusals, signingKey, appIdOf, idRefusal } from "../scripts/release-guard.mjs";

// What stops `npm run release` before it builds or uploads anything, in pure
// Node with no network: scripts/release-guard.mjs on its own, then the real
// scripts/package.mjs --release run in a throwaway copy of the repo, with a
// throwaway HOME and an `ssh` that only records what it was asked.
//   - a release is made from master with everything committed (--force
//     releases anyway)
//   - the signing key is never made because the file is missing, only with
//     --new-key, and an existing one is never replaced: a key made on the spot
//     published a new extension ID, and every installed copy stopped updating
//   - a key whose ID isn't the one the last updates.xml names stops it
//   - a whole release, against the real server behind a local HTTPS proxy and
//     an `ssh` that runs its commands in a throwaway home: the .crx and Zen's
//     .xpi land in /update/ with their manifests, are served without a login,
//     name each other, and the next release replaces them; a server too old
//     to serve updates.json is named as the thing to deploy

const fail = (m) => {
  console.error("FAIL:", m);
  process.exitCode = 1;
};
const ok = (m) => console.log("ok:", m);

const ROOT = new URL("..", import.meta.url).pathname;
const dir = mkdtempSync(join(tmpdir(), "xt-release-"));
const gitIn = (repo, ...args) =>
  execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { stdio: "pipe" });

try {
  // ---- 1. the tree ----
  {
    const repo = join(dir, "tree");
    mkdirSync(repo);
    gitIn(repo, "init", "-q", "-b", "master");
    writeFileSync(join(repo, "a.txt"), "1");
    gitIn(repo, "add", "a.txt");
    gitIn(repo, "commit", "-q", "-m", "one");
    const clean = treeRefusals(repo);
    writeFileSync(join(repo, "a.txt"), "2");
    const edited = treeRefusals(repo);
    gitIn(repo, "checkout", "-q", "-b", "topic");
    const branch = treeRefusals(repo);
    gitIn(repo, "checkout", "-q", "--", "a.txt");
    gitIn(repo, "checkout", "-q", "master");
    writeFileSync(join(repo, "new.js"), "");
    const added = treeRefusals(repo);
    !clean.length && edited.length === 1 && branch.length === 2 && /topic/.test(branch.join()) && added.length === 1
      ? ok("a release is made from master with everything committed: an edit, another branch and a file not added are each refused")
      : fail("tree refusals: " + JSON.stringify({ clean, edited, branch, added }));
  }

  // ---- 2. the key ----
  {
    const file = join(dir, "keys", "xrntube.pem");
    mkdirSync(join(dir, "keys"));
    let refused = null;
    try {
      signingKey(file);
    } catch (err) {
      refused = err.message;
    }
    const pem = (k) => k.export({ type: "pkcs8", format: "pem" });
    const made = signingKey(file, true);
    const mode = statSync(file).mode & 0o777;
    const again = signingKey(file);
    const notReplaced = signingKey(file, true);
    /xrntube\.pem/.test(refused || "") && /--new-key/.test(refused) && mode === 0o600 && pem(again) === pem(made) && pem(notReplaced) === pem(made)
      ? ok("no key file: refused, naming the file and --new-key; with --new-key one is made (0600), and an existing key is read, never replaced")
      : fail("signing key: " + JSON.stringify({ refused, mode: mode.toString(8), same: pem(again) === pem(made), kept: pem(notReplaced) === pem(made) }));
  }

  // ---- 3. the ID updates.xml names ----
  {
    const a = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
    const b = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
    const xml = updateManifest({ id: extensionId(a), version: "2.1.10", codebase: "https://example.invalid/x.crx", crx: Buffer.from("x") });
    appIdOf(xml) === extensionId(a) && !idRefusal(extensionId(a), xml, "updates.xml") && /updates\.xml names extension ID/.test(idRefusal(extensionId(b), xml, "updates.xml") || "") && !idRefusal(extensionId(b), null, "updates.xml")
      ? ok("updates.xml's appid is read back; another key's ID is refused, the same key's and no updates.xml at all are not")
      : fail("ID check: " + JSON.stringify({ read: appIdOf(xml), same: idRefusal(extensionId(a), xml, "x"), other: idRefusal(extensionId(b), xml, "x") }));
  }

  // ---- 4. the real script, in a throwaway copy ----
  // A copy of what --release reads (the script, its two modules and the
  // manifest), committed on master; HOME with a release.json whose server
  // refuses connections at once; and an ssh that answers the reachability
  // probe and records every call. The old script found the ssh host, made a
  // key because there was none, and only then asked the server.
  const repo = join(dir, "repo");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  for (const f of ["scripts/package.mjs", "scripts/crx.mjs", "scripts/release-guard.mjs", "manifest.json", ".gitignore"]) {
    if (existsSync(join(ROOT, f))) copyFileSync(join(ROOT, f), join(repo, f));
  }
  gitIn(repo, "init", "-q", "-b", "master");
  gitIn(repo, "add", ".");
  gitIn(repo, "commit", "-q", "-m", "copy");
  const home = join(dir, "home");
  const config = join(home, ".config", "xrntube");
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, "release.json"), JSON.stringify({ server: "https://127.0.0.1:1/xrntube", ssh: "fake-host" }));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const sshLog = join(dir, "ssh.log");
  writeFileSync(join(bin, "ssh"), `#!/bin/sh\necho "$@" >> "${sshLog}"\nfor a in "$@"; do last="$a"; done\n[ "$last" = true ] && exit 0\nexit 255\n`);
  chmodSync(join(bin, "ssh"), 0o755);
  const keyFile = join(config, "xrntube.pem");
  const release = (...flags) => {
    rmSync(sshLog, { force: true });
    const r = spawnSync("node", [join(repo, "scripts/package.mjs"), "--release", ...flags], {
      env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` },
      encoding: "utf8"
    });
    return { status: r.status, out: (r.stdout || "") + (r.stderr || ""), ssh: existsSync(sshLog) ? readFileSync(sshLog, "utf8") : "" };
  };

  {
    const r = release();
    r.status !== 0 && /xrntube\.pem/.test(r.out) && /--new-key/.test(r.out) && !existsSync(keyFile) && !r.ssh
      ? ok("--release with no key file stops before reaching the server, makes no key, and says --new-key is for a first release")
      : fail("release with no key: " + JSON.stringify({ ...r, keyMade: existsSync(keyFile) }));
  }

  {
    writeFileSync(join(repo, "manifest.json"), readFileSync(join(repo, "manifest.json"), "utf8") + " ");
    const r = release("--new-key");
    gitIn(repo, "checkout", "-q", "--", "manifest.json");
    r.status !== 0 && /not committed/.test(r.out) && !existsSync(keyFile) && !r.ssh
      ? ok("…and a tree with an uncommitted edit is refused before anything else")
      : fail("release from a dirty tree: " + JSON.stringify({ ...r, keyMade: existsSync(keyFile) }));
  }

  {
    const r = release("--new-key");
    const made = existsSync(keyFile);
    made && (statSync(keyFile).mode & 0o777) === 0o600 && /made a signing key/.test(r.out) && r.status !== 0 && /fake-host true/.test(r.ssh) && !/cat >/.test(r.ssh)
      ? ok("with --new-key the key is made (0600), and the release goes on to the server (unreachable here, so nothing is sent)")
      : fail("release --new-key: " + JSON.stringify({ ...r, made }));
  }

  {
    const before = readFileSync(keyFile, "utf8");
    const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
    mkdirSync(join(repo, "dist"), { recursive: true });
    writeFileSync(
      join(repo, "dist", "updates.xml"),
      updateManifest({ id: extensionId(other), version: "2.1.10", codebase: "https://example.invalid/x.crx", crx: Buffer.from("x") })
    );
    const r = release();
    const r2 = release("--new-key");
    const mine = extensionId(createPrivateKey(before));
    r.status !== 0 && r.out.includes(extensionId(other)) && r.out.includes(mine) && !r.ssh && r2.status !== 0 && !r2.ssh && readFileSync(keyFile, "utf8") === before
      ? ok("a key whose ID isn't the one the last updates.xml names stops the release before the server is reached, --new-key or not, and the key is left alone")
      : fail("release with another ID published: " + JSON.stringify({ r, r2, keyKept: readFileSync(keyFile, "utf8") === before }));
  }

  // ---- 5. a whole release, published ----
  await wholeRelease().catch((e) => fail("whole release: " + (e.stack || e)));
} finally {
  rmSync(dir, { recursive: true, force: true });
}

// What a zip holds: { name: bytes }.
function unzip(buf) {
  const files = {};
  const at = buf.length - 22;
  const count = buf.readUInt16LE(at + 10);
  let p = buf.readUInt32LE(at + 16);
  for (let n = 0; n < count; n++) {
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString();
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    files[name] = inflateRawSync(buf.subarray(start, start + size));
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  return files;
}

async function wholeRelease() {
  const base = join(dir, "whole");
  // The repo: everything a package holds, committed on master.
  const repo = join(base, "repo");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  for (const f of ["scripts/package.mjs", "scripts/crx.mjs", "scripts/release-guard.mjs", ".gitignore"]) copyFileSync(join(ROOT, f), join(repo, f));
  for (const f of INCLUDE) cpSync(join(ROOT, f), join(repo, f), { recursive: true });
  gitIn(repo, "init", "-q", "-b", "master");
  gitIn(repo, "add", ".");
  gitIn(repo, "commit", "-q", "-m", "copy");
  const version = JSON.parse(readFileSync(join(repo, "manifest.json"), "utf8")).version;
  const geckoId = JSON.parse(readFileSync(join(repo, "manifest.json"), "utf8")).browser_specific_settings.gecko.id;

  // The server's home: the real sync server, its data where package.mjs's
  // ssh commands write (xrntube-sync/data from the login's home).
  const remote = join(base, "remote");
  const data = join(remote, "xrntube-sync", "data");
  mkdirSync(data, { recursive: true });
  writeFileSync(join(base, "users"), "");
  const port = 5800 + Math.floor(Math.random() * 400);
  const server = spawn("python3", [join(ROOT, "server/xrntube-sync.py"), "--port", String(port), "--data", data, "--users", join(base, "users")], { stdio: "ignore" });

  // The public address: HTTPS (the release wants https://), passing every
  // request to the server as Funnel does. `old` answers .json and .xpi 404,
  // as a server from before Zen updated itself did.
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=127.0.0.1", "-days", "1",
    "-keyout", join(base, "key.pem"), "-out", join(base, "cert.pem")], { stdio: "ignore" });
  let old = false;
  const proxy = createHttpsServer({ key: readFileSync(join(base, "key.pem")), cert: readFileSync(join(base, "cert.pem")) }, (req, res) => {
    if (old && /\.(json|xpi)$/.test(req.url)) {
      res.writeHead(404);
      return res.end("not found");
    }
    const up = httpRequest({ host: "127.0.0.1", port, path: req.url, method: req.method, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    up.on("error", () => (res.writeHead(502), res.end()));
    req.pipe(up);
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  const SERVER = `https://127.0.0.1:${proxy.address().port}/xrntube`;
  const get = (path) =>
    new Promise((resolve, reject) => {
      const r = httpRequest({ host: "127.0.0.1", port, path: "/xrntube" + path }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, type: res.headers["content-type"], encoding: res.headers["content-encoding"], body: Buffer.concat(chunks) }));
      });
      r.on("error", reject);
      r.end();
    });

  const home = join(base, "home");
  const config = join(home, ".config", "xrntube");
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, "release.json"), JSON.stringify({ server: SERVER, ssh: "fake-host" }));
  const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  writeFileSync(join(config, "xrntube.pem"), key.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const bin = join(base, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "ssh"), `#!/bin/sh\nfor a in "$@"; do last="$a"; done\n[ "$last" = true ] && exit 0\ncd "${remote}" && exec sh -c "$last"\n`);
  chmodSync(join(bin, "ssh"), 0o755);
  const release = () =>
    new Promise((resolve) => {
      const p = spawn("node", [join(repo, "scripts/package.mjs"), "--release"], {
        env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, NODE_TLS_REJECT_UNAUTHORIZED: "0", NODE_NO_WARNINGS: "1" }
      });
      let out = "";
      p.stdout.on("data", (d) => (out += d));
      p.stderr.on("data", (d) => (out += d));
      p.on("close", (status) => resolve({ status, out }));
    });

  try {
    for (let i = 0; i < 50 && (await get("/health").then((r) => r.status, () => 0)) !== 200; i++) await new Promise((r) => setTimeout(r, 100));
    const listing = () => readdirSync(join(data, "update")).sort();

    // A server too old for Zen: the .crx goes out, and the release says what to deploy.
    old = true;
    const r0 = await release();
    old = false;
    r0.status !== 0 && /updates\.json answered 404/.test(r0.out) && /deploy the server/.test(r0.out)
      ? ok("a server that doesn't serve updates.json stops the release with 'deploy the server'")
      : fail("release against an old server: " + JSON.stringify(r0));
    // That run published `version`; start again from a clean server.
    rmSync(join(data, "update"), { recursive: true, force: true });
    rmSync(join(repo, "dist"), { recursive: true, force: true });

    const r1 = await release();
    const files1 = listing();
    const json = await get("/update/updates.json");
    const entry = JSON.parse(json.body.toString()).addons[geckoId].updates[0];
    const xpiLink = new URL(entry.update_link);
    const xpi = await get(xpiLink.pathname.replace(/^\/xrntube/, ""));
    const stable = await get("/update/xrntube.xpi");
    const xm = JSON.parse(unzip(xpi.body)["manifest.json"]);
    const xml = (await get("/update/updates.xml")).body.toString();
    const crx = await get(`/update/xrntube-${version}.crx`);
    const crxManifest = JSON.parse(unzip(crx.body.subarray(12 + crx.body.readUInt32LE(8)))["manifest.json"]);
    const want1 = [`xrntube-${version}.crx`, `xrntube-${version}.xpi`, "updates.json", "updates.xml", "xrntube.crx", "xrntube.xpi"].sort();
    r1.status === 0 &&
    JSON.stringify(files1) === JSON.stringify(want1) &&
    entry.version === version &&
    entry.update_link === `${SERVER}/update/xrntube-${version}.xpi` &&
    xpi.status === 200 &&
    xpi.type === "application/x-xpinstall" &&
    entry.update_hash === "sha256:" + createHash("sha256").update(xpi.body).digest("hex") &&
    stable.body.equals(xpi.body) &&
    xm.browser_specific_settings.gecko.update_url === `${SERVER}/update/updates.json` &&
    xm.browser_specific_settings.gecko.id === geckoId &&
    !xm.update_url &&
    xm.version === version &&
    xml.includes(`version='${version}'`) &&
    crxManifest.update_url === `${SERVER}/update/updates.xml` &&
    readFileSync(join(repo, "dist", `xrntube-${version}.xpi`)).equals(xpi.body)
      ? ok(`a release publishes the .crx and Zen's .xpi (${version}), each with its manifest, served without a login; updates.json names the .xpi and its hash, and the .xpi names updates.json`)
      : fail("whole release: " + JSON.stringify({ status: r1.status, out: r1.out, files1, entry, xpiType: xpi.type, gecko: xm.browser_specific_settings, update_url: xm.update_url }));

    // The next release: the server has `version`, so it goes out bumped, and
    // the old packages go.
    const r2 = await release();
    const next = JSON.parse(readFileSync(join(repo, "manifest.json"), "utf8")).version;
    const files2 = listing();
    const entry2 = JSON.parse((await get("/update/updates.json")).body.toString()).addons[geckoId].updates[0];
    const xm2 = JSON.parse(unzip((await get("/update/xrntube.xpi")).body)["manifest.json"]);
    r2.status === 0 &&
    next !== version &&
    entry2.version === next &&
    xm2.version === next &&
    JSON.stringify(files2) === JSON.stringify([`xrntube-${next}.crx`, `xrntube-${next}.xpi`, "updates.json", "updates.xml", "xrntube.crx", "xrntube.xpi"].sort())
      ? ok(`the next release (${next}) replaces both packages and both manifests, and the old versioned files go`)
      : fail("second release: " + JSON.stringify({ status: r2.status, out: r2.out, next, files2, entry2 }));
  } finally {
    server.kill();
    proxy.close();
  }
}

console.log("\nDONE");
