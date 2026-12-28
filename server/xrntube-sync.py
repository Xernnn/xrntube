#!/usr/bin/env python3
"""XrnTube sync server: one JSON document per user, behind HTTP Basic auth.

Made to run on a small home server next to Radicale, published under a path
(e.g. /xrntube) by a reverse proxy such as Tailscale Funnel. Standard library
only, plus `bcrypt` to read an htpasswd file (Radicale's works as-is, so the
calendar password is the sync password).

    GET  /state            200, the document; ETag: "<version>"
    GET  /state?since=<v>  304 and no body when the document is still at
                           version <v>; otherwise as above. In the query, not
                           If-None-Match, so an older server just ignores it
                           (a header would need its own CORS preflight entry)
    PUT  /state            needs If-Match: "<version>" (or "*" to overwrite)
                           200 with the new ETag, or 412 if someone else wrote
                           first — re-read, merge, try again
    GET  /history          the earlier copies kept, newest first:
                           {"items": [{name, version, updated, channels, videos,
                           keywords, allowlist}]}
    GET  /history/<name>   one of them, as the document GET /state would give
    GET  /download/<file>  a file from <data>/downloads (the extension's .zip)
    GET  /update/<file>    a file from <data>/update, no login: updates.xml and
                           the signed .crx it names, and updates.json and the
                           .xpi it names (Zen, Firefox), which a browser's own
                           extension updater fetches (it can't send a login)
    GET  /health           200 "ok", no login (for monitoring)
    HEAD                   any GET above, answered without its body

Every write keeps the copy it replaces, gzipped, under <data>/users/<user>/
history: the newest --keep-recent of them, plus the newest of each of the
last --keep-days days. A "Delete everything" on one device reaches all of
them within a sync, so this is what gets the list back.

A device may sign in with a device token instead of the password,
`Authorization: Bearer xrndev_...`: a login of its own for one device and the
services it names, which the server's owner makes and revokes in
device-tokens.json beside --device-users (the shared xrn-sync users file; the
password stays Radicale's). A token for other services only is answered 403.
A leaked browser profile then holds a login to this service alone, not the
calendar's password.

Any path may carry the mount prefix (/xrntube/state), so it works whether or
not the proxy strips it. The browser extension calls it with an Authorization
header and no cookies, as CORS requests from its own origin, so it needs no
host permission for the server's address. The CORS headers go to extension
origins only (EXTENSION_ORIGIN): a web page gets none, so it can't have its
visitors' browsers send logins here. A write from any other site's page is
refused all the same (from_another_site).

    python3 xrntube-sync.py --data ~/xrntube-sync --users ~/.config/radicale/users --device-users ~/.config/xrn-sync/users
"""
import argparse
import base64
import gzip
import hashlib
import hmac
import ipaddress
import json
import os
import re
import sys
import threading
import time
import zlib
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

import bcrypt

MAX_BODY = 32 * 1024 * 1024
# How many lists and objects deep a document may go. The extension's own nest a handful; json.dump
# gives up near a thousand (the recursion limit), while json.loads takes thousands, more on 3.14.
MAX_DEPTH = 64
FAIL_DELAY_S = 2  # after a wrong password, as Radicale does
MAX_HELD = 8  # wrong logins held for FAIL_DELAY_S at once; any more are answered at once
FAIL_LIMIT = 10  # wrong logins from one address within FAIL_WINDOW_S, then 429 until they age out
FAIL_WINDOW_S = 15 * 60
AUTH_CACHE_S = 600  # a bcrypt check costs ~0.3s on a phone; don't pay it per request
# Connections served at once; one more is answered 503 (Server). Each is a thread, and with no cap
# a flood of connections, each kept up to Handler.timeout by a caller that goes quiet, started a
# thread apiece until the phone ran out of memory, for every service on it. A device makes one
# request at a time, closed when answered (HTTP/1.0), and none waits on the server: there is no
# long-poll (?since= answers at once). The busiest legitimate moment is a burst this server
# answers itself: thirty logins sent at once from one address stay open while ten are checked
# (reserve_attempt), which this leaves room for, with the devices beside it.
MAX_CONNECTIONS = 64
PREFIX = "/xrntube"
# What the extension may read off a reply. Its requests are CORS (it holds no host permission for
# this server), so any other header is hidden from it: ETag is the version it merges against, and
# Date the clock its merges stamp with — unexposed, it read no Date at all, and each device's own
# clock decided which copy of an entry was the newer.
EXPOSE_HEADERS = "ETag, Date"
# Who gets the CORS headers: an extension's pages and worker, chrome-extension://<32 letters a-p>
# in Chromium and moz-extension://<uuid> in Firefox. Not one fixed ID: Firefox gives each install
# its own uuid, and an unpacked copy (the tests, a working copy) has an ID of its own; another
# extension in the same browser could be given a host permission for this server anyway. They
# went to every origin ("*"), and the preflight let any origin send Authorization, so any web page
# could have its visitors' browsers try logins here and read which were right (200 or 401): a
# password guesser spread over every visitor, each one a new address to the lockout. A page now
# fails the preflight, and the login is never sent.
EXTENSION_ORIGIN = re.compile(
    r"chrome-extension://[a-p]{32}|moz-extension://[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
)

args = None
lock = threading.Lock()
auth_cache = {}  # sha256(user:password) -> (user, expires, users-file mtime)
fail_lock = threading.Lock()
fail_settled = threading.Condition(fail_lock)  # a login being checked has been settled
failures = {}  # client address -> [(monotonic time, user name tried)] of its recent wrong logins
checking = {}  # client address -> how many of its logins are being checked right now
held = threading.BoundedSemaphore(MAX_HELD)
devices = None  # DeviceTokens, made on first use: see device_tokens()


def client_address(handler):
    """Who a wrong login is counted for. Behind the local proxy (Funnel) that's the last
    X-Forwarded-For hop, the one the proxy added: anything before it came from the caller, who
    could make up a new address for every guess. The header is only trusted from a loopback peer,
    for the same reason. An IPv6 address counts as its /64: a line comes with at least that many,
    so counted one by one its owner had a new address for every guess and never reached the limit."""
    peer = handler.client_address[0]
    forwarded = handler.headers.get("X-Forwarded-For")
    addr = forwarded.split(",")[-1].strip() if forwarded and peer in ("127.0.0.1", "::1") else peer
    try:
        ip = ipaddress.ip_address(addr)
    except ValueError:
        return addr
    if ip.version == 4:
        return addr
    if ip.ipv4_mapped:
        return str(ip.ipv4_mapped)
    return f"{ipaddress.IPv6Address(int(ip) >> 64 << 64)}/64"


def from_another_site(headers):
    """Whether a request came from another site's page. A browser that was once given the password
    in its own sign-in box sends it again with a form any site posts here, and a text/plain form
    body can be JSON. The browser says where the page was in Sec-Fetch-Site; one too old for that
    still sends Origin with a POST, held against this host's name (or the proxy's X-Forwarded-Host).
    The extension's pages are another origin, and may write."""
    origin = (headers.get("Origin") or "").strip().lower()
    if origin.startswith(("chrome-extension://", "moz-extension://")):
        return False
    site = (headers.get("Sec-Fetch-Site") or "").strip().lower()
    if site:
        return site in ("cross-site", "same-site")
    scheme, _, host = origin.partition("://")
    if scheme not in ("http", "https"):
        return False  # no Origin, or "null"
    ours = [headers.get("Host") or "", *(headers.get("X-Forwarded-Host") or "").split(",")]
    return host_key(host) not in {host_key(h) for h in ours if h.strip()}


def host_key(host):
    """A host as Origin and Host both write it: lower case, without the default port."""
    return host.strip().lower().removesuffix(":443").removesuffix(":80")


def recent_failures(addr, now):
    """This address's wrong logins within FAIL_WINDOW_S; older ones are forgotten. Under fail_lock."""
    recent = [f for f in failures.get(addr, ()) if now - f[0] < FAIL_WINDOW_S]
    if recent:
        failures[addr] = recent
    else:
        failures.pop(addr, None)
    return recent


def locked_out(addr):
    """Whether the address has used up its wrong logins."""
    with fail_lock:
        return len(recent_failures(addr, time.monotonic())) >= FAIL_LIMIT


def reserve_attempt(addr):
    """Waits for a place to check a login from this address in; False once the address has used up
    its wrong logins. A login being checked holds a place until settle_attempt: counted only once
    they had failed, requests sent at once all got past a count of zero while the first were still
    hashing, far more than FAIL_LIMIT guesses. It isn't a wrong login, though: one that finds no
    place left waits for the checks in flight to settle rather than being turned away, so two
    devices signing in at once at an address with a few mistakes behind it never get 429 with the
    right password."""
    with fail_settled:
        now = time.monotonic()
        if len(failures) > 10000:  # a flood from many addresses: forget the stale ones
            for a in [a for a, fs in failures.items() if now - fs[-1][0] >= FAIL_WINDOW_S]:
                del failures[a]
        while True:
            recent = recent_failures(addr, time.monotonic())
            if len(recent) >= FAIL_LIMIT:
                return False
            if len(recent) + checking.get(addr, 0) < FAIL_LIMIT:
                checking[addr] = checking.get(addr, 0) + 1
                return True
            fail_settled.wait(1)


def settle_attempt(addr, user, right):
    """A login reserve_attempt let through has been checked. A wrong one counts against the address,
    under the name it tried. A right one clears that name's mistakes from this address and no one
    else's: any right login cleared the whole address, and behind Funnel every device comes from
    the same few addresses, so a device signing in gave a guesser there its guesses back. None (a
    login already found right, which is a device syncing, or a check that broke) settles nothing."""
    with fail_settled:
        left = checking.get(addr, 1) - 1
        if left > 0:
            checking[addr] = left
        else:
            checking.pop(addr, None)
        if right is False:
            failures.setdefault(addr, []).append((time.monotonic(), user))
        elif right:
            kept = [f for f in failures.get(addr, ()) if f[1] != user]
            if kept:
                failures[addr] = kept
            else:
                failures.pop(addr, None)
        fail_settled.notify_all()


def hold_wrong_login():
    """Holds the answer to a wrong login FAIL_DELAY_S, to slow a guesser down. Each held answer is a
    thread, and many connections each sending a bad password parked one apiece on the phone, so
    at most MAX_HELD are held at a time; past that the lockout is what stops a guesser."""
    if held.acquire(blocking=False):
        try:
            time.sleep(FAIL_DELAY_S)
        finally:
            held.release()


def users_mtime():
    try:
        return os.stat(args.users).st_mtime
    except OSError:
        return 0


def basic_login(header):
    """(user, password) from `Authorization: Basic …`, or (None, None)."""
    if not header or not header.startswith("Basic "):
        return None, None
    try:
        user, _, password = base64.b64decode(header[6:]).decode("utf-8").partition(":")
    except Exception:
        return None, None
    return user, password


def cached_login(header):
    """The user name for a login already found right (the auth cache), else None: no check."""
    user, password = basic_login(header)
    if user is None:
        return None
    hit = auth_cache.get(hashlib.sha256(f"{user}:{password}".encode()).hexdigest())
    return hit[0] if hit and hit[1] > time.time() and hit[2] == users_mtime() else None


def check_login(header):
    """The user name for a valid `Authorization: Basic …`, else None."""
    user, password = basic_login(header)
    if user is None:
        return None
    key = hashlib.sha256(f"{user}:{password}".encode()).hexdigest()
    mtime = users_mtime()
    hit = auth_cache.get(key)
    if hit and hit[1] > time.time() and hit[2] == mtime:
        return hit[0]
    try:
        checked, spare = False, None
        with open(args.users, encoding="utf-8") as f:
            for line in f:
                name, _, hashed = line.strip().partition(":")
                spare = hashed or spare
                if name == user and hashed:
                    checked = True
                    if bcrypt.checkpw(password.encode(), hashed.encode()):
                        auth_cache[key] = (user, time.time() + AUTH_CACHE_S, mtime)
                        return user
        if not checked and spare:
            # A name that isn't there takes as long as a wrong password for one that is, or
            # the time an answer takes says which names exist. The result is never used.
            bcrypt.checkpw(password.encode(), spare.encode())
    except (OSError, ValueError):
        pass
    return None


# ---- device logins ----------------------------------------------------------------------------
# The same block is in every xrn sync server that reads the shared users file.

DEVICE_TOKEN = re.compile(r"xrndev_([0-9a-f]{8})_([A-Za-z0-9_-]{43})")
DEVICE_USER = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
DEVICE_HASH = re.compile(r"[0-9a-f]{64}")
DEVICE_SEEN_S = 600  # when a device was last here is written down at most this often
DEVICE_SPARE = "0" * 64  # what a token whose id isn't listed is held against, so it takes as long


class DeviceTokens:
    """Device logins: `Authorization: Bearer xrndev_<id>_<secret>`, one per device, each for the
    services it names. The server's owner makes and revokes them in device-tokens.json, beside the
    users file, which no server writes:

        {"tokens": [{"id": "<8 hex>", "user": "alex", "device": "laptop",
                     "services": ["xrnloop", "xrnrule"], "sha256": "<SHA-256 of the secret, hex>",
                     "created": <unix seconds>}]}

    Only the secret's SHA-256 is kept, so a copy of the file signs no one in; the secret is 32
    random bytes, which no guessing reaches, so no bcrypt is paid per request. The file is read
    again whenever it (or the users file) changes, so a revoked token is refused from its next
    request on. One that can't be read lets no token in; the password still works. A token signs
    in as its user only while the users file lists them, and only to the services it names. When
    each was last used here goes to device-seen/<service>.json beside it, at most every
    DEVICE_SEEN_S, never on every request."""

    def __init__(self, users_path, service):
        folder = os.path.dirname(os.path.abspath(users_path))
        self.path = os.path.join(folder, "device-tokens.json")
        self.seen_path = os.path.join(folder, "device-seen", f"{service}.json")
        self.users_path = users_path
        self.service = service
        self.lock = threading.Lock()
        self.stamps = None  # the two files' (inode, mtime, size) [tokens] was read from
        self.tokens = {}  # id -> entry, of users the users file lists
        self.seen = None  # id -> unix seconds, as device-seen/<service>.json has them

    @staticmethod
    def stamp(path):
        try:
            st = os.stat(path)
            return st.st_ino, st.st_mtime_ns, st.st_size
        except FileNotFoundError:
            return None
        except OSError as e:
            return "unreadable", e.errno

    def current(self):
        """The tokens as the files say now, read again only when one of them has changed."""
        stamps = (self.stamp(self.path), self.stamp(self.users_path))
        with self.lock:
            if stamps == self.stamps:
                return self.tokens
        tokens = {}
        if stamps[0] is not None:
            try:
                with open(self.path, encoding="utf-8") as f:
                    doc = json.load(f)
                listed = doc.get("tokens") if isinstance(doc, dict) else None
                if not isinstance(listed, list):
                    raise ValueError("not a list of tokens")
                users = set()
                with open(self.users_path, encoding="utf-8") as f:
                    for line in f:
                        name, _, hashed = line.strip().partition(":")
                        if hashed:
                            users.add(name)
                for t in listed:
                    if not isinstance(t, dict):
                        continue
                    token_id, user, services, digest = t.get("id"), t.get("user"), t.get("services"), t.get("sha256")
                    if (isinstance(token_id, str) and isinstance(digest, str) and DEVICE_HASH.fullmatch(digest)
                            and isinstance(user, str) and DEVICE_USER.fullmatch(user) and user in users
                            and isinstance(services, list)):
                        tokens[token_id] = {"user": user, "sha256": digest,
                                            "services": {s for s in services if isinstance(s, str)}}
            except (OSError, ValueError, RecursionError) as e:  # ValueError: also bad UTF-8
                sys.stderr.write(f"{self.path} can't be read, so no device token signs in: {e}\n")
                tokens = {}
        with self.lock:
            self.stamps, self.tokens = stamps, tokens
        return tokens

    def check(self, header):
        """(user, False) for a device token that signs in here; (None, True) for a right one that
        is for other services only; (None, False) for anything else: no device token, or a wrong
        or revoked one."""
        if not header or not header.startswith("Bearer "):
            return None, False
        m = DEVICE_TOKEN.fullmatch(header[7:].strip())
        if not m:
            return None, False
        token_id, secret = m.groups()
        entry = self.current().get(token_id)
        right = hmac.compare_digest(hashlib.sha256(secret.encode()).hexdigest(),
                                    entry["sha256"] if entry else DEVICE_SPARE)
        if not (entry and right):
            return None, False
        if self.service not in entry["services"]:
            return None, True
        self.note(token_id)
        return entry["user"], False

    def note(self, token_id):
        """Writes down that [token_id] was here now, if it last was DEVICE_SEEN_S ago or more."""
        now = int(time.time())
        with self.lock:
            if self.seen is None:
                try:
                    with open(self.seen_path, encoding="utf-8") as f:
                        doc = json.load(f)
                    self.seen = {k: v for k, v in doc.items() if isinstance(v, int)} if isinstance(doc, dict) else {}
                except (OSError, ValueError, RecursionError):
                    self.seen = {}
            if now - self.seen.get(token_id, 0) < DEVICE_SEEN_S:
                return
            # Revoked ones go; the file holds no more than the tokens there are.
            self.seen = {k: v for k, v in self.seen.items() if k in self.tokens}
            self.seen[token_id] = now
            try:
                os.makedirs(os.path.dirname(self.seen_path), mode=0o700, exist_ok=True)
                tmp = f"{self.seen_path}.{os.getpid()}.tmp"
                fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
                with os.fdopen(fd, "w", encoding="utf-8") as f:
                    json.dump(self.seen, f, separators=(",", ":"))
                    f.flush()
                    os.fsync(f.fileno())
                os.replace(tmp, self.seen_path)
            except OSError as e:  # the login counts all the same
                sys.stderr.write(f"{self.seen_path} not written: {e}\n")


def device_tokens():
    """The device logins in device-tokens.json beside --device-users (the shared xrn-sync users
    file, whose users the tokens sign in as), or beside --users when that isn't given."""
    global devices
    users = args.device_users or args.users
    if devices is None or devices.users_path != users:
        devices = DeviceTokens(users, "xrntube")
    return devices


def state_path(user):
    return os.path.join(args.data, "users", user, "state.json")


def is_state(doc):
    return isinstance(doc, dict) and type(doc.get("version")) is int


def newest_kept(user):
    """The newest copy history/ keeps that can be read, or None."""
    d = history_dir(user)
    names = [n for n in os.listdir(d) if HISTORY_NAME.fullmatch(n)] if os.path.isdir(d) else []
    for n in sorted(names, reverse=True):
        try:
            with gzip.open(os.path.join(d, n), "rt", encoding="utf-8") as f:
                doc = json.load(f)
        except (OSError, EOFError, ValueError, zlib.error):  # a damaged copy: the one before it
            continue
        if is_state(doc):
            return doc
    return None


def read_state(user):
    """The user's copy: {"version", "updated", "data"}, version 0 while there is none. Under `lock`.
    One that can't be read (a damaged disk, a write cut off) used to read as "version 0, empty":
    the next device to sync took the empty list for a reset server and wrote over the damaged
    file with If-Match "0", so what it held was gone for good, and the version count started
    again. It is moved aside now, said in the log, and the newest kept copy put in its place,
    older than what the devices have, so each merges with it as with a restored server."""
    path = state_path(user)
    try:
        with open(path, encoding="utf-8") as f:
            doc = json.load(f)
    except FileNotFoundError:
        return {"version": 0, "data": {}}
    except (OSError, ValueError):
        doc = None
    if is_state(doc):
        return doc
    aside = f"{path}.damaged-{datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S.%fZ')}"
    try:
        os.replace(path, aside)
    except OSError:
        aside = path
    kept = newest_kept(user)
    if kept and aside != path:  # never over the only copy of what couldn't be read
        write_state(user, kept)
    sys.stderr.write(f"{user}: state.json can't be read; kept as {os.path.basename(aside)}, "
                     f"and version {kept['version'] if kept else 0} put in its place\n")
    return kept or {"version": 0, "data": {}}


def nested_within(value, limit):
    """Whether no list or object in [value] sits more than [limit] deep, the outermost being 1.
    Walked with a list of its own, not by recursion, so any depth is measured without a stack."""
    todo = [(value, 1)] if isinstance(value, (dict, list)) else []
    while todo:
        value, depth = todo.pop()
        if depth > limit:
            return False
        for v in value.values() if isinstance(value, dict) else value:
            if isinstance(v, (dict, list)):
                todo.append((v, depth + 1))
    return True


def write_state(user, doc):
    path = state_path(user)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(doc, f, ensure_ascii=False, separators=(",", ":"))
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


# ---- history ---------------------------------------------------------------
# One file per kept copy, named by when that copy was written, so names sort
# chronologically: 20261016T141503Z-v00000042.json.gz. index.json beside them
# holds each one's counts, so listing doesn't decompress a few MB per request.
HISTORY_NAME = re.compile(r"\d{8}T\d{6}Z-v\d{8}\.json\.gz")
# What /update/ may serve: a plain file name, no path, no leading dot.
UPDATE_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*\.(?:xml|crx|json|xpi)")
# The packages, sent as they are (never gzipped), and their types.
PACKAGE_TYPES = {".crx": "application/x-chrome-extension", ".xpi": "application/x-xpinstall"}


def history_dir(user):
    return os.path.join(args.data, "users", user, "history")


def read_index(d):
    try:
        with open(os.path.join(d, "index.json"), encoding="utf-8") as f:
            index = json.load(f)
        return index if isinstance(index, dict) else {}
    except (OSError, ValueError):
        return {}


def archive(user, doc):
    """Keep `doc`, the copy a write is about to replace. Caller holds `lock`."""
    if not doc.get("version"):
        return  # nothing was ever written
    try:
        written = datetime.fromisoformat(doc["updated"])
    except (KeyError, TypeError, ValueError):
        written = datetime.now(timezone.utc)
    d = history_dir(user)
    os.makedirs(d, exist_ok=True)
    name = f"{written.astimezone(timezone.utc):%Y%m%dT%H%M%SZ}-v{doc['version']:08d}.json.gz"
    tmp = os.path.join(d, name + ".tmp")
    with gzip.open(tmp, "wt", encoding="utf-8") as f:
        json.dump(doc, f, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp, os.path.join(d, name))

    data = doc.get("data") or {}

    def count(v):
        return len(v) if isinstance(v, (dict, list)) else 0

    index = read_index(d)
    index[name] = {
        "version": doc["version"],
        "updated": written.isoformat(),
        "channels": count(data.get("channels")),
        "videos": count(data.get("videos")),
        "keywords": count((data.get("keywords") or {}).get("list")),
        "allowlist": count((data.get("allowlist") or {}).get("list")),
    }
    names = prune(d)
    index = {n: meta for n, meta in index.items() if n in names}
    tmp = os.path.join(d, "index.json.tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(index, f)
    os.replace(tmp, os.path.join(d, "index.json"))


def prune(d):
    """Drop what the retention rule doesn't keep; return the names left."""
    names = sorted(n for n in os.listdir(d) if HISTORY_NAME.fullmatch(n))
    keep = set(names[-args.keep_recent:]) if args.keep_recent > 0 else set()
    cutoff = (datetime.now(timezone.utc) - timedelta(days=args.keep_days)).strftime("%Y%m%d")
    newest_of_day = {}
    for n in names:  # ascending, so the last one seen per day is its newest
        if n[:8] >= cutoff:
            newest_of_day[n[:8]] = n
    keep |= set(newest_of_day.values())
    for n in names:
        if n not in keep:
            try:
                os.remove(os.path.join(d, n))
            except OSError:
                pass
    return keep


def list_history(user):
    d = history_dir(user)
    if not os.path.isdir(d):
        return []
    index = read_index(d)
    names = sorted((n for n in os.listdir(d) if HISTORY_NAME.fullmatch(n)), reverse=True)
    return [{"name": n, **index.get(n, {})} for n in names]


# The request line and X-Forwarded-For come from the caller. Written to the log as they are, a
# control character in them could rewrite the terminal the log is read in, or (a \r) start a line
# of its own for xrnhub's log reader. Escaped as http.server's own log_message, replaced here, does.
LOG_ESCAPES = str.maketrans({**{c: f"\\x{c:02x}" for c in (*range(0x20), *range(0x7F, 0xA0))}, "\\": "\\\\"})


class Handler(BaseHTTPRequestHandler):
    server_version = "xrntube-sync/1"
    sys_version = ""  # the Server header named the Python version too
    timeout = 120  # seconds of silence before a connection is dropped, so a stalled client can't hold a thread

    def log_message(self, fmt, *a):
        headers = getattr(self, "headers", None)  # none yet on a request line that didn't parse
        who = headers.get("X-Forwarded-For", self.client_address[0]) if headers else "-"
        sys.stderr.write(f"{who} {fmt % a}".translate(LOG_ESCAPES) + "\n")

    def handle(self):
        # A caller hanging up, mid-upload or before the answer is out, is the network, not a fault
        # here: a phone loses its signal, a laptop shuts its lid. One line says so; socketserver
        # printed some 30 lines of traceback for each, which a log reader shows as an error.
        try:
            super().handle()
        except ConnectionError as e:
            self.close_connection = True
            self.log_message("connection dropped: %s", type(e).__name__)

    def parse_request(self):
        if not super().parse_request():
            return False
        # Before the login, which a page elsewhere can have the browser pass for it.
        if self.command not in ("GET", "HEAD", "OPTIONS") and from_another_site(self.headers):
            self.send(403, "refused: sent from another site's page")
            return False
        return True

    def route(self):
        path = self.path.split("?", 1)[0]
        if path == PREFIX or path.startswith(PREFIX + "/"):
            path = path[len(PREFIX):] or "/"
        return path

    def send_cors(self):
        """Vary: Origin, and the CORS headers if the request came from an extension
        (EXTENSION_ORIGIN), naming that origin. True if they were sent."""
        self.send_header("Vary", "Origin")
        origin = self.headers.get("Origin") or ""
        if not EXTENSION_ORIGIN.fullmatch(origin):
            return False
        self.send_header("Access-Control-Allow-Origin", origin)
        self.send_header("Access-Control-Expose-Headers", EXPOSE_HEADERS)
        return True

    def send(self, code, body=b"", ctype="text/plain; charset=utf-8", headers=None):
        if code == 304:  # no body, so neither a type nor a length for one
            self.send_response(304)
            self.send_cors()
            self.send_header("Cache-Control", "no-store")
            for k, v in (headers or {}).items():
                self.send_header(k, v)
            self.end_headers()
            return
        if isinstance(body, str):
            body = body.encode()
        if len(body) > 1024 and "gzip" in (self.headers.get("Accept-Encoding") or ""):
            body = gzip.compress(body, 6)
            headers = {**(headers or {}), "Content-Encoding": "gzip"}
        self.send_response(code)
        self.send_cors()
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def login(self):
        # Ten wrong passwords from one address in 15 minutes lock it out until they age out, as
        # xrnloop-sync and xrnrule-sync do: the delay alone still let a guesser try ~1800 an hour.
        # A login holds a place in the count while it is checked (reserve_attempt). Turned away
        # unchecked, it guessed nothing, so its 429 isn't held.
        addr = client_address(self)
        auth = self.headers.get("Authorization")
        if not (reserve_attempt(addr) if auth else not locked_out(addr)):
            self.send(429, "too many wrong passwords; try again later", headers={"Retry-After": str(FAIL_WINDOW_S)})
            return None
        user, right, elsewhere = None, None, False
        if auth:
            try:
                # A login already found right is a device syncing, not someone signing in, and
                # settles nothing: every round sends the password, and each cleared the count for
                # its whole address. Nor does a device token, which is never a password; a wrong
                # one counts as a wrong password does.
                user = cached_login(auth)
                if not user:
                    user = check_login(auth)
                    right = bool(user)
                if not user:
                    user, elsewhere = device_tokens().check(auth)
                    right = None if user or elsewhere else False
            finally:
                settle_attempt(addr, (basic_login(auth)[0] or "")[:64], right)
        if elsewhere:
            # Its secret was right, so it guessed nothing; a 401 would say the token is wrong.
            self.send(403, "this device's login doesn't reach xrntube")
            return None
        if not user:
            if auth:  # a request with none guessed nothing, and needn't hold a thread for it
                hold_wrong_login()
            self.send(401, "login required", headers={"WWW-Authenticate": 'Basic realm="XrnTube"'})
            return None
        return user

    def do_OPTIONS(self):  # CORS preflight: no login, and nothing allowed but to an extension
        self.send_response(204)
        if self.send_cors():
            self.send_header("Access-Control-Allow-Methods", "GET, PUT, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Authorization, If-Match, Content-Type, Content-Encoding")
            self.send_header("Access-Control-Max-Age", "86400")
        self.end_headers()

    def do_GET(self):
        path = self.route()
        if path == "/health":
            return self.send(200, "ok")
        if path.startswith("/update/"):
            # Public on purpose, and only these kinds of file: what
            # scripts/package.mjs --release puts there is the extension's own
            # code and the manifests naming it, the same for every user.
            name = path[len("/update/"):]
            file = os.path.join(args.data, "update", name)
            if UPDATE_NAME.fullmatch(name) and os.path.isfile(file):
                with open(file, "rb") as f:
                    data = f.read()
                if name.endswith(".xml"):
                    return self.send(200, data, "application/xml; charset=utf-8")
                if name.endswith(".json"):
                    return self.send(200, data, "application/json; charset=utf-8")
                self.send_response(200)  # sent as is, never gzipped
                self.send_header("Content-Type", PACKAGE_TYPES[os.path.splitext(name)[1]])
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                if self.command != "HEAD":
                    self.wfile.write(data)
                return
            return self.send(404, "not found")
        user = self.login()
        if not user:
            return
        if path == "/state":
            with lock:
                doc = read_state(user)
            etag = {"ETag": f'"{doc["version"]}"'}
            # A device that holds exactly what it last agreed with us asks
            # whether we moved on; mostly we didn't, and the whole list (a
            # few hundred KB even gzipped) stays put. That is every idle poll.
            since = parse_qs(urlsplit(self.path).query).get("since", [""])[0]
            if since and doc["version"] and since == str(doc["version"]):
                return self.send(304, headers=etag)
            body = json.dumps(doc.get("data") or {}, ensure_ascii=False, separators=(",", ":"))
            return self.send(200, body, "application/json; charset=utf-8", etag)
        if path == "/history":
            with lock:
                items = list_history(user)
            return self.send(200, json.dumps({"items": items}), "application/json; charset=utf-8")
        if path.startswith("/history/"):
            name = os.path.basename(path[len("/history/"):])
            file = os.path.join(history_dir(user), name)
            if HISTORY_NAME.fullmatch(name) and os.path.isfile(file):
                # A damaged copy raised out of here: no answer, and a traceback in the log.
                try:
                    with gzip.open(file, "rt", encoding="utf-8") as f:
                        doc = json.load(f)
                    if not is_state(doc):
                        raise ValueError("not a kept copy")
                except (OSError, EOFError, ValueError, RecursionError, zlib.error) as e:
                    sys.stderr.write(f"{user}: history/{name} can't be read: {type(e).__name__}\n")
                    return self.send(500, "that copy can't be read")
                body = json.dumps(doc.get("data") or {}, ensure_ascii=False, separators=(",", ":"))
                return self.send(200, body, "application/json; charset=utf-8")
        if path.startswith("/download/"):
            name = os.path.basename(path[len("/download/"):])
            file = os.path.join(args.data, "downloads", name)
            if name and os.path.isfile(file):
                with open(file, "rb") as f:
                    data = f.read()
                self.send_response(200)
                self.send_header("Content-Type", "application/zip" if name.endswith(".zip") else "application/octet-stream")
                self.send_header("Content-Disposition", f'attachment; filename="{name}"')
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                if self.command != "HEAD":
                    self.wfile.write(data)
                return
        self.send(404, "not found")

    # A GET's answer without its body, as curl -I and monitors ask: http.server answered 501
    # "Unsupported method", which a log reader that rates every 5xx as an error shows as one.
    do_HEAD = do_GET

    def do_PUT(self):
        path = self.route()
        user = self.login()
        if not user:
            return
        if path != "/state":
            return self.send(404, "not found")
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:  # raised here, it dropped the connection with no answer
            return self.send(400, "bad Content-Length")
        if length <= 0 or length > MAX_BODY:
            return self.send(413, "body missing or too large")
        raw = self.rfile.read(length)
        if len(raw) < length:
            # The connection closed part way, as a reverse proxy closes this side when the
            # device's drops. What came is no document, so it isn't read as one.
            self.close_connection = True
            return self.send(400, "the upload stopped short")
        if (self.headers.get("Content-Encoding") or "").lower() == "gzip":
            # Inflated with the limit the plain body has: MAX_BODY above is the compressed length,
            # and a few KB of gzip can hold gigabytes. A body that isn't gzip is answered, too;
            # gzip.decompress() raised here, and the connection closed with no reply.
            try:
                raw = zlib.decompressobj(16 + zlib.MAX_WBITS).decompress(raw, MAX_BODY + 1)
            except zlib.error:
                return self.send(400, "body is not gzip")
            if len(raw) > MAX_BODY:
                return self.send(413, "body missing or too large")
        try:
            data = json.loads(raw)
            if not isinstance(data, dict):
                raise ValueError
        except (ValueError, RecursionError):  # nested past the parser's depth: no traceback, a 400
            return self.send(400, "body must be a JSON object")
        if not nested_within(data, MAX_DEPTH):
            # Parsed, but past what json.dump can write back: it raised RecursionError after the
            # copy before was kept, and the device got no answer. Refused before anything is written.
            return self.send(400, f"body nested deeper than {MAX_DEPTH} levels")
        # Half of an emoji (a title cut in its middle) is a string to a browser, which sends it as
        # "\ud83d", and to json.loads, but UTF-8 has no bytes for it: writing the state raised, so
        # that device got no answer, and none to any later round, with the title still in its list.
        # Stored as U+FFFD, which its next merge takes over its own copy.
        text = json.dumps(data, ensure_ascii=False)
        try:
            text.encode()
        except UnicodeEncodeError:
            data = json.loads(text.encode("utf-16", "surrogatepass").decode("utf-16", "replace"))
        want = (self.headers.get("If-Match") or "").strip()
        if not want:
            return self.send(428, "If-Match required")
        with lock:
            cur = read_state(user)
            if want != "*" and want.strip('"') != str(cur["version"]):
                return self.send(412, "changed since you read it", headers={"ETag": f'"{cur["version"]}"'})
            version = cur["version"] + 1
            try:
                archive(user, cur)
            except OSError as e:  # a full disk must not stop sync itself
                sys.stderr.write(f"history: could not keep v{cur['version']} for {user}: {e}\n")
            write_state(user, {"version": version, "updated": datetime.now(timezone.utc).isoformat(), "data": data})
        self.send(200, '{"ok":true}', "application/json", {"ETag": f'"{version}"'})


class Server(ThreadingHTTPServer):
    """A thread per connection, as ThreadingHTTPServer, but at most MAX_CONNECTIONS of them at
    once. One more is answered 503 and closed by the thread that accepts connections, which starts
    no thread for it."""

    # How many may wait to be accepted. Five, the default, is fewer than can come together: the sixth
    # waited a second for its next try, or was cut off.
    request_queue_size = 128

    BUSY_TEXT = b"too many connections at once; try again shortly"
    BUSY = (
        "HTTP/1.0 503 Service Unavailable\r\n"
        f"Server: {Handler.server_version}\r\n"
        "Content-Type: text/plain; charset=utf-8\r\n"
        f"Content-Length: {len(BUSY_TEXT)}\r\n"
        "Retry-After: 10\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
    ).encode() + BUSY_TEXT

    def __init__(self, *a, **kw):
        super().__init__(*a, **kw)
        self.slots = threading.BoundedSemaphore(MAX_CONNECTIONS)
        # Connections turned away, said in the log at most once a minute: a flood is one line, not
        # one per connection. Only the accepting thread uses these.
        self.turned_away, self.said_at = 0, None

    def process_request(self, request, client_address):
        if not self.slots.acquire(blocking=False):
            self.turned_away += 1
            now = time.monotonic()
            if self.said_at is None or now - self.said_at >= 60:
                sys.stderr.write(
                    f"warning: all {MAX_CONNECTIONS} connections in use; {self.turned_away} turned away (503) since the last such line\n"
                )
                self.turned_away, self.said_at = 0, now
            try:
                request.sendall(self.BUSY)  # a few bytes into a new socket's empty buffer: doesn't block
            except OSError:
                pass
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self.slots.release()  # no thread started, so none will give it back
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.slots.release()


def main():
    global args
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=5233)
    p.add_argument("--data", required=True, help="where the documents live")
    p.add_argument("--users", required=True, help="htpasswd file with bcrypt hashes")
    p.add_argument("--device-users", help="the users file device-tokens.json sits beside, whose users "
                                          "its tokens sign in as (default: --users)")
    p.add_argument("--keep-recent", type=int, default=40, help="earlier copies kept regardless of age")
    p.add_argument("--keep-days", type=int, default=30, help="days for which the day's newest copy is kept")
    args = p.parse_args()
    args.data = os.path.expanduser(args.data)
    args.users = os.path.expanduser(args.users)
    args.device_users = os.path.expanduser(args.device_users) if args.device_users else None
    os.makedirs(os.path.join(args.data, "downloads"), exist_ok=True)
    os.makedirs(os.path.join(args.data, "update"), exist_ok=True)
    srv = Server((args.host, args.port), Handler)
    sys.stderr.write(f"xrntube-sync on http://{args.host}:{args.port}, data in {args.data}\n")
    srv.serve_forever()


if __name__ == "__main__":
    main()
