#!/usr/bin/env python3
"""
(ai) Floodgate before/after demo. Python standard library only.

  page      Time the page for one visitor with nobody else there.
  tune      Find how fast Floodgate can let people in before anyone sees an error.
  compare   Start the servers and run every scenario on this machine.
  serve     Start the servers and leave them running (for a second machine).
  capacity  Find how many requests a second this machine can answer.
  flood     Send visitors to one URL, or to a site described in targets/.
            This file is all a second machine needs.
  info      Print the settings and choices as JSON (the dashboard reads this).

Floodgate itself lives in another repo: set FLOODGATE_PATH if it isn't in the
default place. See README.md.
"""

import argparse
import base64
import contextlib
import fcntl
import http.client
import ipaddress
import json
import math
import multiprocessing
import os
import random
import re
import resource
import signal
import socket
import sqlite3
import ssl
import subprocess
import sys
import threading
import time
from pathlib import Path
from urllib.parse import urljoin, urlsplit

HERE = Path(__file__).resolve().parent
ROOT = Path(os.environ.get("FLOODGATE_PATH")
            or next(iter(sorted(HERE.parent.glob("floodgate/*floodgate"))), HERE.parent / "floodgate/floodgate")).expanduser().resolve()
SITE = HERE / "site"
RUN = HERE / ".run"
TARGETS = HERE / "targets"
HERD_BIN = Path.home() / "Library/Application Support/Herd/bin"
PAGE_MARK = "DEMO-PAGE-OK"
GATE_PORT, SITE_PORT = 8801, 8802


# (ai) Hosts outside this machine and its network that the user has explicitly allowed (--allow-host).
ALLOWED_HOSTS = set()


class HostNotAllowed(Exception):
    pass


def check_host(host):
    """Never flood a public site by accident, including one we were redirected to."""
    host = (host or "").lower()
    if host in ALLOWED_HOSTS or host == "localhost" or host.endswith((".localhost", ".test", ".local")):
        return
    try:
        address = ipaddress.ip_address(host)
        if address.is_private or address.is_loopback:
            return
    except ValueError:
        pass
    raise HostNotAllowed(f"{host} is not a local address")


def where(url):
    """Plain words for what a URL points at."""
    host = (urlsplit(url).hostname or "").lower()
    if host in ("localhost", "127.0.0.1", "::1") or host.endswith(".localhost"):
        return "this machine"
    if host.endswith((".test", ".local")):
        return "this machine or local network"
    try:
        if ipaddress.ip_address(host).is_private:
            return "local network"
    except ValueError:
        pass
    return "public address"


# --- one test at a time, and its progress --------------------------------------

class Run:
    """Holds the lock for a test and keeps .run/live.json up to date for the dashboard."""

    def __init__(self, command, about, scenarios=()):
        self.data = {"command": command, "pid": os.getpid(), "state": "running", "error": "", "started": time.time(),
                     "about": about, "scenarios": list(scenarios), "current": None, "timelines": {}, "saved": None}

    def __enter__(self):
        RUN.mkdir(exist_ok=True)
        self.lock = open(RUN / "run.lock", "w")
        for attempt in range(20):  # (ai) the dashboard touches this lock for an instant to see if a test is running
            try:
                fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError:
                if attempt == 19:
                    sys.exit("Another test is already running. Wait for it to finish, or stop it first.")
                time.sleep(0.1)
        self.write()
        return self

    def __exit__(self, kind, error, _):
        if kind is None:
            self.data["state"] = "done"
        elif kind is KeyboardInterrupt or (kind is SystemExit and error.code == 143):
            self.data["state"] = "stopped"
        else:
            self.data["state"], self.data["error"] = "failed", str(error)
        self.write()
        self.lock.close()

    def write(self):
        self.data["updated"] = time.time()
        draft = RUN / "live.json.tmp"
        draft.write_text(json.dumps(self.data))
        os.replace(draft, RUN / "live.json")  # (ai) in one step, so a reader never sees half a file

    @contextlib.contextmanager
    def part(self, about, scenarios, **extra):
        """One of several tests in the same run, starting with a clean slate."""
        self.data.update(about=about, scenarios=list(scenarios), current=None, timelines={}, **extra)
        self.write()
        yield self

    def scenario(self, name):
        self.data["current"] = name
        self.write()
        return lambda timeline: self.tick(name, timeline)

    def tick(self, name, timeline):
        self.data["timelines"][name] = timeline
        self.write()

    def save(self, settings, results, kind="results", **extra):
        out = RUN / f"{kind}-{int(time.time())}.json"
        out.write_text(json.dumps({"command": self.data["command"], "started": self.data["started"],
                                   "floodgate": self.data["about"].get("floodgate"), "about": self.data["about"],
                                   "settings": {k: v for k, v in settings.items() if k != "run"},
                                   "results": dict(results), **extra}, indent=2))
        self.data["saved"] = out.name
        print(f"\nSaved to {out}")


# --- visitors ---------------------------------------------------------------

# (ai) How a crowd arrives: its share in each tenth of the window. "even" and "random" are worked out below. The report card draws the same shapes.
SHAPES = {
    "wave": [10, 33, 84, 157, 214, 214, 157, 84, 33, 10],
    "rush": [171, 281, 189, 126, 85, 57, 38, 26, 17, 11],
}
PATTERNS = ["even", "random", "once", *SHAPES]


def arrivals(pattern, visitors, seconds):
    """When each visitor arrives, in seconds from the start."""
    if pattern == "even":
        return [seconds * i / max(1, visitors - 1) for i in range(visitors)]
    if pattern == "random":
        dice = random.Random(visitors)  # (ai) the same clusters and gaps every time, so runs can be compared
        return sorted(dice.uniform(0, seconds) for _ in range(visitors))
    if pattern == "once":
        return [min(1, seconds) * i / visitors for i in range(visitors)]
    shares = SHAPES[pattern]
    total, times, tenth, before = sum(shares), [], 0, 0
    for i in range(visitors):
        place = (i + 0.5) / visitors * total
        while place > before + shares[tenth]:
            before += shares[tenth]
            tenth += 1
        times.append((tenth + (place - before) / shares[tenth]) * seconds / len(shares))
    return times


# (ai) Local sites use certificates made on this machine, which Python doesn't know. Every other site's certificate is checked.
LOCAL_TLS = ssl._create_unverified_context()


def open_connection(u, timeout):
    if u.scheme != "https":
        return http.client.HTTPConnection(u.hostname, u.port, timeout=timeout)
    local = u.hostname == "localhost" or u.hostname.endswith((".localhost", ".test"))
    return http.client.HTTPSConnection(u.hostname, u.port, timeout=timeout, context=LOCAL_TLS if local else None)


class Visitor(threading.Thread):
    """One visitor: opens the link, follows redirects, waits in line if asked to."""

    def __init__(self, url, start_at, timeout, max_wait, expect, over, key=""):
        super().__init__(daemon=True)
        self.key, self.home = key, urlsplit(url).netloc  # (ai) the key goes to the site under test only, never to Floodgate or a redirect elsewhere
        self.cost = None
        self.over = over  # (ai) set when the test has its answer, so nobody asks for anything more
        self.url, self.start_at, self.expect = url, start_at, expect.encode()
        self.phase = "coming"  # (ai) then loading, waiting, and finally in or failed
        self.timeout, self.max_wait = timeout, max_wait
        self.log = []
        self.cookies = {}  # (ai) per host:port, so the two apps never mix cookies
        self.result = {"ok": False, "why": "", "queued": False, "gate": False,
                       "slowest": 0.0, "page": None, "total": 0.0, "arrived": 0.0, "done_at": 0.0,
                       # (ai) For checking Floodgate's line: when they joined, their place, the last time
                       # they were told to keep waiting, and when they were told to come in.
                       "join": None, "position": None, "refused_at": 0.0, "admitted_at": None}

    def get(self, url):
        u = urlsplit(url)
        check_host(u.hostname)
        jar = self.cookies.setdefault(u.netloc, {})
        headers = {"User-Agent": "floodgate-demo", "Accept": "*/*", "Connection": "close"}
        if jar:
            headers["Cookie"] = "; ".join(f"{k}={v}" for k, v in jar.items())
        if self.key and u.netloc == self.home:
            headers["X-Load-Report-Key"] = self.key
        conn = open_connection(u, self.timeout)
        began = time.monotonic()
        status = None
        try:
            conn.request("GET", (u.path or "/") + (f"?{u.query}" if u.query else ""), headers=headers)
            resp = conn.getresponse()
            body = resp.read()
            status = resp.status
        finally:
            took = time.monotonic() - began
            # (ai) One request = one connection here. Anything the site doesn't answer with a quick
            # redirect was a try at the slow page, including the connections it dropped.
            gate = "/floodgate/" in u.path
            slow = not gate and status not in (301, 302, 303, 307, 308)
            self.log.append((began, gate, slow, status is None))
            self.result["slowest"] = max(self.result["slowest"], took)
            conn.close()
        for line in resp.msg.get_all("Set-Cookie") or []:
            name, _, rest = line.partition("=")
            jar[name.strip()] = rest.split(";", 1)[0]
        self.cost = read_cost(resp)
        return resp.status, resp.getheader("Location"), body, took

    def visit(self):
        url, deadline = self.url, time.monotonic() + self.max_wait
        for _ in range(12):
            if self.over.is_set():
                return "not needed"
            asked = time.monotonic()
            status, location, body, took = self.get(url)
            if "/floodgate/" in urlsplit(url).path:
                self.result["gate"] = True
            if status in (301, 302, 303, 307, 308) and location:
                url = urljoin(url, location)
                continue
            if status != 200:
                return f"HTTP {status}"
            u = urlsplit(url)
            # (ai) Checked first: the waiting page carries the site's branding, so it could contain the expected text.
            if not ("/floodgate/" in u.path and b'id="position"' in body):
                if self.expect not in body:
                    return "unexpected page"
                self.result["ok"], self.result["page"] = True, took
                return ""
            self.result["queued"] = True
            self.result["join"], self.result["refused_at"] = (asked, time.monotonic()), asked
            self.phase = "waiting"
            line = f"{u.scheme}://{u.netloc}{u.path}"
            every = 3.0
            while True:
                if time.monotonic() > deadline:
                    return "still in line at the end"
                time.sleep(every * random.uniform(0.85, 1.15))
                if self.over.is_set():
                    return "not needed"
                asked = time.monotonic()
                try:
                    status, _, body, _ = self.get(line + "/status")
                except (OSError, http.client.HTTPException):
                    continue  # (ai) the real page also just polls again
                if status != 200:
                    continue
                state = json.loads(body)
                every = max(3.0, float(state.get("poll") or 3))
                self.result["position"] = state.get("position")
                if state.get("admitted"):
                    self.result["admitted_at"] = time.monotonic()
                    break
                self.result["refused_at"] = asked
            self.phase = "loading"
            url = f"{line}/pass" + (f"?{u.query}" if u.query else "")
        return "redirect loop"

    def run(self):
        time.sleep(max(0.0, self.start_at - time.monotonic()))
        self.phase = "loading"
        began = self.result["arrived"] = time.monotonic()
        try:
            self.result["why"] = self.visit()
        except socket.timeout:
            self.result["why"] = f"gave up after {self.timeout:.0f}s"
        except HostNotAllowed as e:
            self.result["why"] = str(e)
        except (OSError, http.client.HTTPException, ValueError) as e:
            self.result["why"] = type(e).__name__
        self.result["done_at"] = time.monotonic()
        self.result["total"] = self.result["done_at"] - began
        self.phase = "in" if self.result["ok"] else "failed"


def pct(values, q):
    s = sorted(values)
    return s[min(len(s) - 1, round(q / 100 * (len(s) - 1)))] if s else None


def check_line(rows):
    """Did Floodgate do its job? Only counts what is certain, allowing for requests that overlap."""
    line = sorted((r for r in rows if r["admitted_at"] and r["position"] is not None), key=lambda r: r["position"])
    # (ai) Out of turn: told to come in, while someone ahead of them was still told to wait afterwards.
    out_of_turn, latest_refusal = 0, 0.0
    for r in line:
        out_of_turn += latest_refusal > r["admitted_at"]
        latest_refusal = max(latest_refusal, r["refused_at"])
    # (ai) Out of order: got a place ahead of someone who had already finished joining before they asked.
    out_of_order, earliest_joined = 0, float("inf")
    for r in reversed(line):
        out_of_order += r["join"][0] > earliest_joined
        earliest_joined = min(earliest_joined, r["join"][1])
    # (ai) Speed: the slope of the best straight line through (place in line, time let in).
    per_minute = None
    if len(line) >= 20:
        n = len(line)
        mx, my = sum(r["position"] for r in line) / n, sum(r["admitted_at"] for r in line) / n
        spread = sum((r["position"] - mx) ** 2 for r in line)
        slope = sum((r["position"] - mx) * (r["admitted_at"] - my) for r in line) / spread if spread else 0
        per_minute = 60 / slope if slope > 0 else None
    return {"waited": len(line), "out_of_turn": out_of_turn, "out_of_order": out_of_order,
            "skipped": sum(1 for r in rows if r["ok"] and not r["gate"]), "let_in_per_minute": per_minute}


def entry_times(rows):
    """Seconds from being let in to seeing the page: typical for the first and the last third let in."""
    line = sorted((r for r in rows if r["ok"] and r["admitted_at"]), key=lambda r: r["admitted_at"])
    times = [r["done_at"] - r["admitted_at"] for r in line]
    third = len(times) // 3
    return {"early": pct(times[:third], 50), "late": pct(times[-third:], 50)} if third else {"early": None, "late": None}


def personal_times(rows):
    """What each person who got in went through, in seconds: in line, then loading, and the whole of it."""
    def both(values):
        return {"typical": pct(values, 50), "longest": max(values, default=None)}

    ok = [r for r in rows if r["ok"]]
    # (ai) In line: from arriving to being told to come in. Someone who never had to wait spent no time there.
    line = [r["admitted_at"] - (r["done_at"] - r["total"]) if r["admitted_at"] else 0.0 for r in ok]
    return {"line": both(line), "page": both([r["total"] - w for r, w in zip(ok, line)]), "whole": both([r["total"] for r in ok])}


SLOW_SHARE = 0.05  # (ai) how many people may get a slow page before a setup fails: a few are always unlucky


def soft_limits(a, page_time):
    """Seconds of blank page that only a few people may exceed, and that nobody may.
    Each is a number of seconds, or a multiple of the page's best case for a page that can't be that fast: whichever is longer."""
    limit = max(a.slow_after, a.slow_times * page_time)
    return limit, max(limit, a.never_after, a.never_times * page_time)


def slow_page(r, limit):
    """Soft failure: the page came, but it took too long from being let in (or arriving, with no line)."""
    return bool(r["ok"] and r["done_at"] - (r["admitted_at"] or r["arrived"]) > limit)


def slow_line(r, limit):
    """Soft failure: the waiting page itself took too long to appear. Time in line after that doesn't count."""
    return bool(r["join"] and r["join"][1] - r["arrived"] > limit)


def stuck(v, limit):
    """Is or was this visitor looking at a blank page for longer than anyone may? Counts people who are still looking at it."""
    r = v.result
    since = r["admitted_at"] or r["arrived"]
    still = v.phase == "loading" and since and time.monotonic() - since > limit
    return bool(still or slow_page(r, limit) or slow_line(r, limit))


def flood(url, visitors, ramp, timeout, max_wait, expect=PAGE_MARK, tick=None, until=None, too_slow=None, key="", pattern="even"):
    """Send the crowd. `until(point)` sees each second's counts and can end the test early by returning True.
    With `too_slow` (the two numbers from soft_limits), also counts the soft failures."""
    # (ai) macOS allows only 256 open files by default, too few for 500 sockets.
    soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
    if soft < 4096:
        cap = 4096 if hard == resource.RLIM_INFINITY else min(4096, hard)
        resource.setrlimit(resource.RLIMIT_NOFILE, (cap, hard))

    start = time.monotonic() + 0.5
    over = threading.Event()
    crowd = [Visitor(url, start + at, timeout, max_wait, expect, over, key) for at in arrivals(pattern, visitors, ramp)]
    for v in crowd:
        v.start()
    # (ai) Once a second, note where everyone is. This is the graph over time.
    timeline = []
    while True:
        busy = any(v.is_alive() for v in crowd)
        phases = [v.phase for v in crowd]
        timeline.append({"t": round(max(0.0, time.monotonic() - start), 1),
                         **{p: phases.count(p) for p in ("coming", "loading", "waiting", "in", "failed")}})
        if too_slow:
            limit, never = too_slow
            timeline[-1]["slow"] = sum(slow_page(v.result, limit) or slow_line(v.result, limit) for v in crowd)
            timeline[-1]["stuck"] = sum(stuck(v, never) for v in crowd)
        if tick:
            tick(timeline)
        if not busy:
            break
        if until and until(timeline[-1]):
            over.set()
            break
        time.sleep(1)

    # (ai) Copies, because after an early end some visitors are still finishing their last request.
    failed = [v.phase == "failed" for v in crowd]
    rows = [dict(v.result) for v in crowd]
    ok = [r for r in rows if r["ok"]]
    log = [entry for v in crowd for entry in list(v.log)]

    def rate(entries):
        """Average over the first `ramp` seconds (the rush), and the busiest single second."""
        seconds = {}
        for entry in entries:
            s = int(entry[0] - start)
            seconds[s] = seconds.get(s, 0) + 1
        rush = sum(1 for entry in entries if entry[0] - start < ramp)
        return {"rush": rush / ramp if ramp else None, "peak": max(seconds.values(), default=0)}

    last_in = max((r["done_at"] - start for r in ok), default=None)
    why = {}
    for r, bad in zip(rows, failed):
        if bad and not r["ok"]:
            why[r["why"]] = why.get(r["why"], 0) + 1
    slow = too_slow and {
        "limit": limit, "page": sum(slow_page(r, limit) for r in rows), "page_of": len(ok),
        "line": sum(slow_line(r, limit) for r in rows), "line_of": sum(1 for r in rows if r["join"]),
        "never": never, "stuck": timeline[-1]["stuck"]}
    # (ai) What the pass criteria look at: from arriving, or from being let in, to having the whole page.
    waits = sorted(r["done_at"] - (r["admitted_at"] or r["arrived"]) for r in ok)
    return {
        "response": {"p95": waits[math.ceil(0.95 * len(waits)) - 1], "longest": waits[-1]} if waits else {"p95": None, "longest": None},
        "url": url, "visitors": visitors, "got_in": len(ok), "failures": why, "slow": slow,
        "unfinished": visitors - len(ok) - sum(why.values()),  # (ai) not in yet when the test was ended early
        "saw_waiting_page": sum(r["queued"] for r in rows),
        "skipped_queue": sum(1 for r in ok if not r["gate"]),
        "page_p50": pct([r["page"] for r in ok], 50),
        "page_p95": pct([r["page"] for r in ok], 95),
        "hang_p95": pct([r["slowest"] for r in rows], 95),
        "total_p50": pct([r["total"] for r in ok], 50),
        "last_in": last_in, "timeline": timeline, "line": check_line(rows), "entry": entry_times(rows), "person": personal_times(rows),
        "cost": typical_cost([v.cost for v in crowd if v.result["ok"]]),
        "per_second": {
            "site": rate([e for e in log if not e[1]]), "slow": rate([e for e in log if e[2]]),
            "floodgate": rate([e for e in log if e[1]]), "dropped": rate([e for e in log if e[3]]),
            "served": len(ok) / last_in if last_in else 0,
        },
    }


def rate_table(results):
    pair = lambda r: f"{'-' if r['rush'] is None else format(r['rush'], '.0f')} / {r['peak']}"  # noqa: E731
    out = ["| Scenario | All connections to site | Slow page requests | Slow pages delivered | Dropped | Connections to Floodgate |",
           "|---|---|---|---|---|---|"]
    for name, r in results:
        p = r["per_second"]
        out.append(f"| {name} | {pair(p['site'])} | {pair(p['slow'])} | {p['served']:.1f} | {pair(p['dropped'])} | {pair(p['floodgate'])} |")
    return "\n".join(out)


def table(results):
    sec = lambda v: "-" if v is None else f"{v:.1f}s"  # noqa: E731
    out = ["| Scenario | Got in | Page load, typical / slowest 5% | Longest blank wait (95%) | Saw waiting page | Last one in | Failures |",
           "|---|---|---|---|---|---|---|"]
    for name, r in results:
        fails = ", ".join(f"{k}: {n}" for k, n in sorted(r["failures"].items())) or "none"
        out.append(f"| {name} | {r['got_in']}/{r['visitors']} | {sec(r['page_p50'])} / {sec(r['page_p95'])} "
                   f"| {sec(r['hang_p95'])} | {r['saw_waiting_page']} | {sec(r['last_in'])} | {fails} |")
    return "\n".join(out)


# --- servers ----------------------------------------------------------------

def php():
    """For everything in this repo: PHP 8.6 or newer."""
    return os.environ.get("PHP") or (str(HERD_BIN / "php86") if (HERD_BIN / "php86").exists() else "php")


def floodgate_php():
    """Floodgate is a separate app, still on Laravel 12, which can't start a session on PHP 8.6. Once it is on Laravel 13, use php() instead."""
    return os.environ.get("FLOODGATE_PHP") or (str(HERD_BIN / "php84") if (HERD_BIN / "php84").exists() else php())


def read_cost(resp):
    """What the page says it cost (see site/LoadReport.php): milliseconds, and the worker's memory in MB. None if it doesn't say."""
    cost = {k: float(v) for k, v in re.findall(r"(\w+);dur=([\d.]+)", resp.getheader("Server-Timing") or "")}
    memory = resp.getheader("X-Load-Report-Memory")
    if not memory or not {"total", "boot", "cpu", "db", "redis"} <= cost.keys():
        return None
    return {**{k: cost[k] for k in ("total", "boot", "cpu", "db", "redis")}, "memory_mb": int(memory) / 1024 ** 2}


def typical_cost(costs):
    costs = [c for c in costs if c]
    return {k: pct([c[k] for c in costs], 50) for k in costs[0]} if costs else None


def time_one(path, key):
    """One visitor, nobody else there. Seconds until the answer starts, and until the whole page has arrived."""
    conn = http.client.HTTPConnection("127.0.0.1", SITE_PORT, timeout=60)
    began = time.monotonic()
    try:
        conn.request("GET", path, headers={"Connection": "close", "X-Load-Report-Key": key})
        resp = conn.getresponse()
        first = time.monotonic() - began
        body = resp.read()
        whole = time.monotonic() - began
    finally:
        conn.close()
    if resp.status != 200 or PAGE_MARK.encode() not in body:
        sys.exit(f"The demo site answered {path} with HTTP {resp.status}. See the logs in {RUN}.")
    return {"first": first, "whole": whole, "cost": read_cost(resp)}


def server_facts(key):
    """Cores, memory and workers, as the site reports them."""
    conn = http.client.HTTPConnection("127.0.0.1", SITE_PORT, timeout=10)
    try:
        conn.request("GET", "/load-report", headers={"Connection": "close", "X-Load-Report-Key": key})
        resp = conn.getresponse()
        body = resp.read()
        return json.loads(body) if resp.status == 200 else None
    finally:
        conn.close()


def one_visitor(servers, a):
    """The best case for this page. Call it before any crowd arrives."""
    def warm(path, times):
        samples = [time_one(path, servers.key) for _ in range(times)]
        return {**{k: pct([s[k] for s in samples], 50) for k in ("first", "whole")}, "cost": typical_cost([s["cost"] for s in samples])}

    page = getattr(a, "page", "slow")
    delay = a.work_ms / 1000 if page == "slow" else 0
    found = {"cold": servers.cold, "warm": warm(PAGES[page]["open"], 3 if delay < 5 else 2), "raw": warm("/fast", 3),
             "delay": delay, "at": time.time(), "server": server_facts(servers.key)}
    cost = found["warm"]["cost"]
    if cost:
        print(f"Of {cost['total']:.0f} ms: {cost['boot']:.1f} starting up, {cost['cpu']:.1f} computing, {cost['db']:.1f} database, "
              f"{cost['redis']:.1f} Redis. {cost['memory_mb']:.0f} MB a worker.")
    print(f"One visitor alone: {found['cold']['whole']:.3f}s on the first load, {found['warm']['whole']:.3f}s warm. "
          f"{delay:g}s of that is the built-in delay. The raw page takes {found['raw']['whole']:.3f}s.", flush=True)
    if page in ("slow", "nothing", "cpu"):  # (ai) kept per page, so the dashboard can show it before the next run
        remember("one-visitor", {**recall("one-visitor"), page_key(a): found})
    return found


def page_key(a):
    """The dashboard's name for a page: its built-in delay in milliseconds, or "cpu"."""
    return "cpu" if a.page == "cpu" else str(a.work_ms if a.page == "slow" else 0)


def recall(name):
    try:
        return json.loads((RUN / f"{name}.json").read_text())
    except (OSError, ValueError):
        return {}


def remember(name, value):
    draft = RUN / f"{name}.json.tmp"
    draft.write_text(json.dumps(value))
    os.replace(draft, RUN / f"{name}.json")


def addresses(a):
    """Where Floodgate and the demo site will answer."""
    # (ai) Floodgate ignores ports when it decides whether a return address is its own, so
    # the two servers need different host names or visitors are never sent back to the site.
    gate_host = a.gate_host or ("localhost" if a.public_host == "127.0.0.1" else socket.gethostname())
    if gate_host == a.public_host:
        sys.exit("--gate-host and --public-host must be different names for this machine.")
    return f"http://{gate_host}:{GATE_PORT}", f"http://{a.public_host}:{SITE_PORT}"


class Servers:
    """Floodgate and the demo site, each with its own PHP workers and throwaway data."""

    def __init__(self, a, backend, join_max):
        # (ai) "lua" is Redis with Floodgate's optional lock-free mode.
        self.lua, self.backend = backend == "lua", "redis" if backend == "lua" else backend
        self.a, self.join_max = a, join_max
        self.procs = []
        self.key = os.urandom(16).hex()  # (ai) new for every start and never saved. The site reports its costs only to this key.
        self.gate_url, self.site_url = addresses(a)

    def __enter__(self):
        try:
            self.start()
        except BaseException:
            self.stop()
            raise
        return self

    def __exit__(self, *_):
        self.stop()

    def start(self):
        a = self.a
        for port in (GATE_PORT, SITE_PORT):
            if self.listening(port):
                sys.exit(f"Port {port} is already in use. Stop whatever is using it and try again.")
        for need in (ROOT / "vendor/autoload.php", SITE / "vendor/autoload.php"):
            if not need.exists():
                sys.exit(f"Missing {need}. Check FLOODGATE_PATH and run composer install (see README.md).")

        tag = f"fgdemo-{self.backend}-{int(time.time())}"
        run = RUN / tag
        self.metrics = run / "metrics"
        self.metrics.mkdir(parents=True)
        db = run / "floodgate.sqlite"
        db.touch()
        site_db = sqlite3.connect(str(run / "site.sqlite"))
        site_db.execute("PRAGMA journal_mode=WAL")
        site_db.execute("CREATE TABLE visits (id INTEGER PRIMARY KEY, at REAL)")
        site_db.commit()
        site_db.close()
        for d in ("framework/cache/data", "framework/views", "framework/sessions", "logs"):
            (SITE / "storage" / d).mkdir(parents=True, exist_ok=True)

        key = lambda: "base64:" + base64.b64encode(os.urandom(32)).decode()  # noqa: E731
        common = {**os.environ, "APP_ENV": "local", "APP_DEBUG": "false", "LOG_CHANNEL": "stderr", "LOG_LEVEL": "warning"}
        gate_env = {
            **common, "APP_NAME": "FloodgateDemo", "APP_KEY": key(), "APP_URL": self.gate_url,
            "DB_CONNECTION": "sqlite", "DB_DATABASE": str(db), "SESSION_DRIVER": "file",
            "CACHE_STORE": self.backend, "FLOODGATE_CACHE": self.backend, "CACHE_PREFIX": tag + "-",
            # (ai) Own Redis database and prefix, so nothing else on this Redis is touched.
            "REDIS_DB": "14", "REDIS_CACHE_DB": "14", "REDIS_PREFIX": tag + ":",
            "FLOODGATE_ACCOUNTS_AUTH": "true", "FLOODGATE_DB": "true",
            "FLOODGATE_LUA": "true" if self.lua else "false", "DEMO_METRICS_DIR": str(self.metrics),
            "FLOODGATE_SECRET": key(), "FLOODGATE_JOIN_MAX": str(self.join_max),
            "DEMO_QUEUE": "demo", "DEMO_RATE": str(a.rate), "DEMO_BURST": str(a.burst), "DEMO_SITE_URL": self.site_url,
        }
        subprocess.run([floodgate_php(), "artisan", "migrate", "--force", "--quiet"], cwd=ROOT, env=gate_env, check=True)
        seeded = subprocess.run([floodgate_php(), str(HERE / "seed.php")], cwd=ROOT, env=gate_env, check=True,
                                stdout=subprocess.PIPE, universal_newlines=True).stdout
        public_key = re.search(r"PUBLIC_KEY=(\S+)", seeded).group(1)
        site_env = {
            **common, "APP_NAME": "DemoSite", "APP_KEY": key(), "APP_URL": self.site_url,
            # (ai) Busy-only mode counts arrivals in the site's cache, so it has to be a shared, fast one.
            "CACHE_STORE": "redis", "CACHE_PREFIX": tag + "-", "SESSION_DRIVER": "array",
            "REDIS_DB": "14", "REDIS_CACHE_DB": "14", "REDIS_PREFIX": tag + "-site:",
            "DB_CONNECTION": "sqlite", "DB_DATABASE": str(run / "site.sqlite"),
            "FLOODGATE_URL": self.gate_url, "FLOODGATE_PUBLIC_KEY": public_key, "FLOODGATE_THRESHOLD": "0",
            "DEMO_QUEUE": "demo", "DEMO_WORK_MS": str(a.work_ms), "DEMO_BUSY_AT": str(a.busy_at), "LOAD_REPORT_KEY": self.key,
        }
        self.spawn("floodgate", ROOT, GATE_PORT, a.gate_workers, gate_env, run)
        self.spawn("site", SITE, SITE_PORT, a.site_workers, site_env, run)
        self.wait_for(GATE_PORT, "/up")
        # (ai) A plain file, so the site's own code hasn't run yet and the next request is a true first load.
        self.wait_for(SITE_PORT, "/ping.txt")
        self.cold = time_one(PAGES[getattr(a, "page", "slow")]["open"], self.key)

    def spawn(self, name, app, port, workers, env, run):
        # (ai) What `artisan serve` runs, minus its .env watcher, which would drop our settings.
        # Floodgate goes through gate.php, which also records where each request's time went.
        router = (HERE / "gate.php" if name == "floodgate"
                  else app / "vendor/laravel/framework/src/Illuminate/Foundation/resources/server.php")
        # (ai) PHP starts this many extra processes, and the first one serves pages too. It ignores 1, so two workers
        # can't be asked for: start three and end one. tests/test_workers.py checks the real number.
        extra = 2 if workers == 2 else workers - 1
        with open(run / f"{name}.log", "w") as log:
            server = subprocess.Popen(
                [floodgate_php() if name == "floodgate" else php(), "-S", f"{self.a.host}:{port}", str(router)], cwd=app / "public",
                env={**env, "PHP_CLI_SERVER_WORKERS": str(extra)}, stdout=log, stderr=log, start_new_session=True)
        self.procs.append(server)
        if workers == 2:
            for _ in range(100):
                children = subprocess.run(["pgrep", "-P", str(server.pid)], stdout=subprocess.PIPE, universal_newlines=True).stdout.split()
                if len(children) == extra:
                    os.kill(int(children[0]), signal.SIGKILL)
                    return
                time.sleep(0.05)
            sys.exit(f"The {name} server did not start two workers. See the logs in {run}.")

    def wait_for(self, port, path):
        why = ""
        for _ in range(50):
            try:
                c = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                c.request("GET", path)
                status = c.getresponse().status
                c.close()
                if status == 200:
                    return
                why = f"HTTP {status}"
            except (OSError, http.client.HTTPException) as e:
                why = str(e)
            time.sleep(0.2)
        sys.exit(f"The server on port {port} did not start ({why}). See the logs in {RUN}.")

    def stop(self):
        for p in self.procs:
            try:
                os.killpg(p.pid, signal.SIGTERM)  # (ai) only the process groups we started
            except ProcessLookupError:
                pass
            p.wait()
        # (ai) PHP's worker processes finish their current page before they let go of the port.
        deadline = time.monotonic() + 15
        while self.procs and time.monotonic() < deadline and any(map(self.listening, (GATE_PORT, SITE_PORT))):
            time.sleep(0.2)
        self.procs = []

    @staticmethod
    def listening(port):
        with socket.socket() as s:
            return s.connect_ex(("127.0.0.1", port)) == 0


# --- where Floodgate's time went ----------------------------------------------

def read_metrics(folder, workers):
    """Summarise the per-request lines written by gate.php."""
    rows = [json.loads(line) for f in folder.glob("*.jsonl") for line in f.read_text().splitlines()]
    rows = [r for r in rows if r["kind"] in ("join", "status", "pass")]
    if not rows:
        return None
    mean = lambda k: sum(r[k] for r in rows) / len(rows)  # noqa: E731
    busy = {}  # (ai) worker-milliseconds used in each 5-second window
    first = min(r["at"] for r in rows)
    for r in rows:
        window = int((r["at"] - first) // 5)
        busy[window] = busy.get(window, 0) + r["total"]
    return {
        "requests": len(rows), "total": mean("total"), "total_p95": pct([r["total"] for r in rows], 95),
        "db": mean("db"), "redis": mean("redis"), "cpu": mean("cpu"),
        # (ai) Not database, Redis or CPU: nearly all of it is sleeping until the queue lock is free.
        # CPU spent inside a database or Redis call is counted twice, so this is a slight underestimate.
        "waiting": sum(max(0.0, r["total"] - r["db"] - r["redis"] - r["cpu"]) for r in rows) / len(rows),
        "queries": mean("queries"), "db_failed": sum(r["db_failed"] for r in rows),
        "peak_busy": 100 * max(busy.values()) / (workers * 5000),
    }


def metrics_table(results):
    out = ["| Scenario | Requests | Average / slowest 5% | SQLite | Redis | CPU | Waiting for lock | Queries per request | SQLite errors | Workers busy at peak |",
           "|---|---|---|---|---|---|---|---|---|---|"]
    for name, r in results:
        m = r.get("floodgate")
        if m:
            out.append(f"| {name} | {m['requests']} | {m['total']:.0f} / {m['total_p95']:.0f} ms | {m['db']:.1f} ms | {m['redis']:.1f} ms "
                       f"| {m['cpu']:.1f} ms | {m['waiting']:.1f} ms | {m['queries']:.2f} | {m['db_failed']} | {m['peak_busy']:.0f}% |")
    return "\n".join(out)


# --- commands ---------------------------------------------------------------

# (ai) What protects the page, and how Floodgate stores the line: name, backend, join limit, protection.
SCENARIOS = {
    "before": ("Before: no queue", "redis", 2000, "open"),
    "limit60": ("Queue, join limit 60 (default)", "redis", 60, "always"),
    "database": ("Queue, join limit 2000, database", "database", 2000, "always"),
    "redis": ("Queue, join limit 2000, Redis", "redis", 2000, "always"),
    "lua": ("Queue, join limit 2000, Redis + Lua", "lua", 2000, "always"),
    "busy": ("Queue only when busy, Redis + Lua", "lua", 2000, "busy"),
}

# (ai) What the page does. The same list is in site/routes/web.php.
PAGES = {
    "slow": {"open": "/open", "always": "/protected", "busy": "/busy"},
    "nothing": {"open": "/fast", "always": "/fast/protected", "busy": "/fast/busy"},
    "redis": {"open": "/redis", "always": "/redis/protected", "busy": "/redis/busy"},
    "database": {"open": "/database", "always": "/database/protected", "busy": "/database/busy"},
    "cpu": {"open": "/cpu", "always": "/cpu/protected", "busy": "/cpu/busy"},
}
WORKER_MB = 30  # (ai) memory one worker of the demo site uses, measured on a 12-core Mac. A real app's workers use more.
CPU_MS = 500  # (ai) roughly what the processor page takes alone on a 12-core Mac. Only used to decide how long to measure.


def floodgate_version():
    """The Floodgate commit under test, so a result can be traced back to the code it measured."""
    git = subprocess.run(["git", "-C", str(ROOT), "describe", "--tags", "--always", "--dirty"],
                         stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, universal_newlines=True)
    return git.stdout.strip() or "unknown"


def about_compare(a):
    """Everything someone needs to see to know what a comparison is pointed at."""
    gate_url, site_url = addresses(a)
    return {
        "target": "Sample site", "where": where(site_url), "gate_url": gate_url, "expect": PAGE_MARK,
        "pages": [{"scenario": SCENARIOS[k][0], "url": site_url + PAGES[a.page][SCENARIOS[k][3]],
                   "stored_in": SCENARIOS[k][1], "join_limit": SCENARIOS[k][2], "protection": SCENARIOS[k][3]}
                  for k in a.only or SCENARIOS],
        "page": a.page, "visitors": a.visitors, "ramp": a.ramp, 
        "slow_after": a.slow_after, "never_after": a.never_after, "slow_times": a.slow_times, "never_times": a.never_times,
        "queue": {"rate": a.rate, "burst": a.burst, "busy_at": a.busy_at},
        "site_workers": a.site_workers, "gate_workers": a.gate_workers, "work_ms": a.work_ms if a.page == "slow" else None,
        "floodgate": floodgate_version(), "floodgate_path": str(ROOT),
    }


def compare(a):
    about = about_compare(a)
    scenarios = [SCENARIOS[k] for k in a.only or SCENARIOS]
    print(f"Floodgate: {about['floodgate']} ({ROOT})")
    limit = f" Site limit: {a.site_workers * 1000 / a.work_ms:.0f} pages/s." if a.page == "slow" and a.work_ms else ""
    print(f"{a.visitors} visitors over {a.ramp:.0f}s. Page: {a.page}.{limit} Queue: {a.rate}/min, burst {a.burst}.\n")
    results = []
    with Run("compare", about, [s[0] for s in scenarios]) as run:
        # (ai) One at a time on purpose: side by side they would slow each other down.
        for name, backend, join_max, protection in scenarios:
            print(f"Running: {name} ...", flush=True)
            tick = run.scenario(name)
            with Servers(a, backend, join_max) as s:
                if not results:
                    about["one_visitor"] = one_visitor(s, a)
                result = flood(s.site_url + PAGES[a.page][protection], a.visitors, a.ramp, a.timeout, a.max_wait, tick=tick,
                               too_slow=soft_limits(a, about["one_visitor"]["warm"]["whole"]), key=s.key)
                result["floodgate"] = read_metrics(s.metrics, a.gate_workers)
                results.append((name, result))
        print("\nWhat visitors saw\n" + table(results))
        print("\nConnections per second (average during the rush / busiest second)\n" + rate_table(results))
        print("\nWhere Floodgate's time went, per request\n" + metrics_table(results))
        run.save(vars(a), results)


def hammer(job):
    """One client process: `threads` visitors asking again the moment they get an answer."""
    port, path, threads, seconds, limit, *rest = job
    timeout = rest[0] if rest else 15
    times, errors, lock = [], [], threading.Lock()
    stop_at = time.monotonic() + seconds

    def loop():
        while time.monotonic() < stop_at and len(times) + len(errors) < limit:
            began = time.monotonic()
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
            try:
                conn.request("GET", path, headers={"Connection": "close"})
                resp = conn.getresponse()
                resp.read()
                bad = None if resp.status in (200, 302) else f"HTTP {resp.status}"
            except (OSError, http.client.HTTPException) as e:
                bad = type(e).__name__
            finally:
                conn.close()
            with lock:
                if bad:
                    errors.append(bad)
                else:
                    times.append(time.monotonic() - began)

    crew = [threading.Thread(target=loop) for _ in range(threads)]
    began = time.monotonic()
    for t in crew:
        t.start()
    for t in crew:
        t.join()
    return times, errors, time.monotonic() - began


SPARE = 0.9  # (ai) recommend a little less than the fastest speed that held
TRIAL_SECONDS = 45  # (ai) long enough for a site that is falling behind to show it
CONFIRM_SECONDS = 180  # (ai) a line that has moved this long without an error keeps moving, so the rest is calculated


def soft_failures(result):
    """Reasons a setup fails without a single error: too many people looked at a blank page for too long, or anyone did for far too long."""
    slow = result["slow"]
    worst = [f"{slow['stuck']} waited more than {slow['never']:.1f}s, which nobody should"] if slow["stuck"] else []
    return worst + [f"{slow[k]} of {slow[k + '_of']} waited more than {slow['limit']:.1f}s for the {what}"
            for k, what in (("page", "page"), ("line", "waiting page")) if slow[k] > slow[k + "_of"] * SLOW_SHARE]


def judge(result, page_time, rate):
    """Did this speed hold? Errors fail it, and so do slow pages, and pages that keep getting slower: those become errors in a longer rush."""
    reasons, failed = [], sum(result["failures"].values())
    if failed:
        reasons.append(f"{failed} saw an error after {result['timeline'][-1]['t']:.0f}s, so it was stopped")
    reasons += soft_failures(result)
    early, late = result["entry"]["early"], result["entry"]["late"]
    if late is not None and late - early > page_time / 2:
        reasons.append(f"pages were getting slower ({early:.1f}s, then {late:.1f}s)")
    line = result["line"]
    problems = [f"{line[k]} {text}" for k, text in (("skipped", "skipped the line"), ("out_of_turn", "let in out of turn"),
                                                      ("out_of_order", "given a place out of order")) if line[k]]
    speed = line["let_in_per_minute"]
    # (ai) A trial that failed and was cut short is mostly the opening burst, too brief to judge Floodgate's speed by.
    if speed and not (reasons and result["unfinished"]) and abs(speed - rate) > rate * 0.15:
        problems.append(f"let in {speed:.0f} a minute instead of {rate}")
    return {"ok": not reasons, "reasons": reasons, "floodgate_problems": problems}


def tune(a):
    """Tune each page speed in turn. Together the saved answers make the dashboard's report card."""
    pages, problems = a.pages or [a.work_ms], []
    with Run("tune", {}) as run:
        for i, key in enumerate(pages):
            run.data["plan"] = {"pages": pages, "at": i}
            try:
                tune_page(for_page(a, key), run)
            except RuntimeError as e:  # (ai) one page that can't be measured shouldn't cost us the others
                problems.append(f"Page {key}: {e}")
                print(problems[-1], flush=True)
        if problems:
            raise RuntimeError(" ".join(problems))


def for_page(a, key):
    """The same settings, for one row of the report card."""
    page, work_ms = ("cpu", CPU_MS) if key == "cpu" else ("slow" if key else "nothing", key)
    return argparse.Namespace(**{**vars(a), "page": page, "work_ms": work_ms, "timeout": max(a.timeout, 3 * work_ms / 1000)})


def worker_counts():
    return sorted({4, 8, os.cpu_count() or 8, 16, 32, 64})


def workers(a):
    """How many pages a second can the server deliver with more or fewer workers?"""
    a = for_page(a, a.pages[0] if a.pages else a.work_ms)
    a.only, a.visitors, a.ramp = ["before"], None, None
    about = about_compare(a)
    name = lambda n: f"{n} workers"  # noqa: E731
    with Run("workers", about, map(name, a.counts)) as run:
        for n in a.counts:
            about["site_workers"] = a.site_workers = n
            run.scenario(name(n))
            with Servers(a, "redis", 2000) as s:
                if "one_visitor" not in about:
                    about["one_visitor"] = one_visitor(s, a)
                limit = measure_limit(a, PAGES[a.page]["open"])
            saved = recall("worker-limits")
            saved.setdefault(page_key(a), {})[str(n)] = {"limit": limit, "at": time.time()}
            remember("worker-limits", saved)
            print(f"{n} workers: {limit:.1f} pages a second", flush=True)


def measure_limit(a, path):
    """Pages a second with every worker kept busy: twice as many visitors as workers, asking again and again."""
    # (ai) This counts pages delivered, not patience. PHP's workers don't share the waiting requests evenly, so some wait far longer.
    patience = max(60, 10 * a.work_ms / 1000)
    if a.work_ms >= 100:
        done = [hammer((SITE_PORT, path, a.site_workers * 2, max(12, 6 * a.work_ms / 1000), 100000, patience))]
    else:  # (ai) quick pages can outrun one Python process, and macOS has a limited number of outgoing ports
        with multiprocessing.Pool(4) as pool:
            done = pool.map(hammer, [(SITE_PORT, path, max(1, a.site_workers // 2), 5, 2000, patience)] * 4)
    errors = [e for d in done for e in d[1]]
    answered = sum(len(d[0]) for d in done)
    if errors or not answered:
        kinds = ", ".join(f"{k}: {errors.count(k)}" for k in sorted(set(errors)))
        raise RuntimeError(f"Could not measure the server's limit ({kinds or 'no answers'}; {answered} pages were delivered).")
    return answered / max(d[2] for d in done)


def tune_page(a, run):
    """Find the fastest speed Floodgate can let people in at, for this page and this server."""
    a.only = ["lua"]
    paths = PAGES[a.page]
    # (ai) Letting in more at once than there are workers would tie up the site, and new arrivals need it to reach the queue.
    a.burst = min(a.burst, max(1, a.site_workers // 2))
    # (ai) A slow page needs longer trials, or it would pass for the wrong reason.
    trial_seconds = max(TRIAL_SECONDS, 12 * a.work_ms / 1000)
    confirm_seconds = max(CONFIRM_SECONDS, 20 * a.work_ms / 1000)
    a_second, pattern = a.visitors / max(a.ramp, 1), getattr(a, "pattern", "even")
    about = about_compare(a)
    about["queue"].update(rate=None, tuning=True)  # (ai) the rate is what we are looking for
    about["pages"][0]["join_limit"] = 2 * a.visitors  # (ai) everyone comes from one address, so it must not be what stops them
    found = {"page_time": None, "limit": None, "unprotected": None, "needs_queue": None, "trials": [], "fastest": None, "recommended": None}
    results = []
    first, bare = "Finding the server's limit", "No protection"
    names = [first, bare, *(f"Floodgate at {p}% of the limit" for p in a.speeds)]
    print(f"Floodgate: {about['floodgate']} ({ROOT})")
    does = "uses the processor" if a.page == "cpu" else f"always takes {a.work_ms} ms"
    print(f"{a.visitors} visitors over {a.ramp:.0f}s. The page {does}. {a.site_workers} site workers.\n")

    with run.part(about, names, tune=found):
        def attempt(name, rate, visitors, percent, enough=float("inf")):
            if name not in run.data["scenarios"]:
                run.data["scenarios"].append(name)
            about["queue"]["rate"] = rate
            tick = run.scenario(name)
            settings = argparse.Namespace(**{**vars(a), "rate": rate})
            with Servers(settings, "lua", 2 * a.visitors) as s:
                # (ai) One error settles it, and so do too many slow pages. There is nothing to learn from the rest of a failed trial.
                r = flood(s.site_url + paths["always"], visitors, visitors / a_second, a.timeout, visitors / rate * 60 + 120, tick=tick,
                          until=lambda now: now["failed"] or now["stuck"] or now["slow"] > 2 * SLOW_SHARE * visitors or now["t"] >= enough,
                          too_slow=limits, key=s.key, pattern=pattern)
                r["floodgate"] = read_metrics(s.metrics, a.gate_workers)
            row = {"name": name, "percent": percent, "rate": rate, "visitors": visitors, "got_in": r["got_in"], "early": r["entry"]["early"],
                   "late": r["entry"]["late"], "last_in": r["last_in"], "line": r["line"], "person": r["person"],
                   "unfinished": r["unfinished"], "slow": r["slow"], "clears": visitors / rate * 60 + found["page_time"], **judge(r, found["page_time"], rate)}
            results.append((name, r))
            print(f"{name}: {rate} a minute, {visitors} visitors: {'held' if row['ok'] else 'FAILED, ' + '; '.join(row['reasons'])}"
                  + (f". Floodgate: {'; '.join(row['floodgate_problems'])}" if row["floodgate_problems"] else ""), flush=True)
            return row

        run.scenario(first)
        with Servers(a, "lua", 2 * a.visitors) as s:
            about["one_visitor"] = one_visitor(s, a)
            found["page_time"] = about["one_visitor"]["warm"]["whole"]
            limits = soft_limits(a, getattr(a, "baseline", None) or found["page_time"])  # (ai) the report card keeps its limits from its starting point
            a.timeout = max(a.timeout, limits[1] + 5)  # (ai) so nobody gives up before we can call them stuck
            found["limit"] = measure_limit(a, paths["open"])
            print(f"Limit: {found['limit']:.1f} pages a second. One page alone takes {found['page_time']:.2f}s.", flush=True)
            r = flood(s.site_url + paths["open"], a.visitors, a.ramp, a.timeout, a.max_wait, tick=run.scenario(bare),
                      too_slow=limits, key=s.key, pattern=pattern)
            found["needs_queue"] = r["got_in"] < r["visitors"] or bool(soft_failures(r))
            found["unprotected"] = {"visitors": r["visitors"], "got_in": r["got_in"], "page_p50": r["page_p50"], "last_in": r["last_in"],
                                    "person": r["person"], "slow": r["slow"]}
            results.append((bare, r))
            print(f"No protection: {r['got_in']} of {r['visitors']} got in.", flush=True)

        if not found["needs_queue"]:
            print("\nThis page takes the whole surge without a queue.")
            run.data["scenarios"] = [first, bare]
            run.save(vars(a), results, "tune", tune=found)
            return found

        def trial(percent):
            rate = max(1, round(found["limit"] * 60 * percent / 100))
            visitors = min(a.visitors, max(60, round(rate / 60 * trial_seconds) + a.burst))
            found["trials"].append(attempt(f"Floodgate at {percent}% of the limit", rate, visitors, percent))

        for percent in sorted(a.speeds):
            trial(percent)
            if not found["trials"][-1]["ok"]:  # (ai) faster ones would only fail harder
                tried = {t["name"] for t in found["trials"]}
                run.data["scenarios"] = [n for n in names if n in (first, bare) or n in tried]
                break
        if not found["trials"][0]["ok"] and min(a.speeds) > 25:
            trial(25)
            found["trials"].sort(key=lambda t: t["percent"])
        for t in found["trials"]:
            if not t["ok"]:
                break
            found["fastest"] = t["rate"]

        if found["fastest"]:
            rate = found["fastest"] * SPARE
            for go in range(3):
                rate = max(1, int(rate // 10 * 10) if rate >= 100 else int(rate))
                row = attempt("Confirming with everyone" + (f", try {go + 1}" if go else ""), rate, a.visitors, None, confirm_seconds)
                found["trials"].append(row)
                if row["ok"]:
                    found["recommended"] = row
                    break
                rate *= SPARE

        best = found["recommended"]
        about["queue"]["rate"] = best["rate"] if best else None
        if best:
            rest = f" Stopped there with no errors. All {best['visitors']} would be in after about {best['clears']:.0f}s." if best["unfinished"] else ""
            print(f"\nRecommended: let in {best['rate']} a minute. {best['got_in']} of {best['visitors']} got in, the last after {best['last_in']:.0f}s.{rest}")
        else:
            print("\nNo safe speed found. Give the site more workers or a faster page, then try again.")
        run.save(vars(a), results, "tune", tune=found)
    return found


def page(a):
    """Time the page for one visitor, with nobody else there."""
    a.page, a.only = "slow", ["before"]
    about = about_compare(a)
    about.update(visitors=1, ramp=0, queue=None)
    with Run("page", about, ["One visitor alone"]) as run:
        run.scenario("One visitor alone")
        with Servers(a, "redis", 2000) as s:
            about["one_visitor"] = one_visitor(s, a)


def capacity(a):
    """How many requests a second can this machine answer when nothing is slowed down on purpose?"""
    targets = [
        ("Small file, no Laravel (test ceiling)", SITE_PORT, "/ping.txt", [32]),
        ("Laravel page, no pause", SITE_PORT, "/fast", [1, 8, 32]),
        ("Floodgate: join the line", GATE_PORT, "/floodgate/demo", [1, 8, 32]),
    ]
    procs = 4
    print(f"{os.cpu_count()} CPU cores. Site workers: {a.site_workers}. Floodgate workers: {a.gate_workers}, backend: {a.backend}.\n")
    print("| What | Visitors at once | Requests per second | Typical | Slowest 5% | Errors |\n|---|---|---|---|---|---|")
    with Run("capacity", {"target": "Sample site"}), Servers(a, a.backend, 0), multiprocessing.Pool(procs) as pool:
        for port, path in ((SITE_PORT, "/fast"), (GATE_PORT, "/floodgate/demo")):
            hammer((port, path, 8, 2, 200))  # (ai) warm up, not counted
        for name, port, path, levels in targets:
            for level in levels:
                n = min(procs, level)
                # (ai) At most 2,000 requests a step: macOS has about 16,000 outgoing ports to reuse.
                done = pool.map(hammer, [(port, path, level // n, a.seconds, 2000 // n)] * n)
                times = [t for d in done for t in d[0]]
                errors = [e for d in done for e in d[1]]
                per_second = len(times) / max(d[2] for d in done)
                ms = lambda q: "-" if not times else f"{pct(times, q) * 1000:.0f} ms"  # noqa: E731
                print(f"| {name} | {level} | {per_second:.0f} | {ms(50)} | {ms(95)} | {len(errors)} |", flush=True)


def serve(a):
    with Servers(a, a.backend, a.join_max) as s:
        print(f"Before:    {s.site_url}/open\nAfter:     {s.site_url}/protected\nWhen busy: {s.site_url}/busy\n\n"
              "Press Ctrl+C to stop.", flush=True)
        try:
            while True:
                time.sleep(1)
        except KeyboardInterrupt:
            print("\nStopping.")


def read_target(name):
    """One site's settings, from targets/<name>.json."""
    if not re.fullmatch(r"[A-Za-z0-9_-]+", name):
        sys.exit("A target name can only have letters, numbers, dashes and underscores.")
    try:
        target = json.loads((TARGETS / f"{name}.json").read_text())
    except FileNotFoundError:
        sys.exit(f"There is no targets/{name}.json.")
    except ValueError as e:
        sys.exit(f"targets/{name}.json is not valid JSON: {e}")
    if not isinstance(target, dict) or not target.get("url") or not target.get("expect"):
        sys.exit(f"targets/{name}.json needs at least 'url' and 'expect'.")
    return target


def flood_cmd(a):
    if bool(a.url) == bool(a.target):
        sys.exit("Give either a URL or --target, not both.")
    target = read_target(a.target) if a.target else {}
    a.url = a.url or target["url"]
    a.expect = a.expect or target.get("expect") or PAGE_MARK
    for key, default in CROWD.items():
        if getattr(a, key) is None:
            setattr(a, key, target.get(key, default))

    # (ai) A settings file is never enough to test a public site: --allow-host has to be typed each time.
    ALLOWED_HOSTS.update(h.lower() for h in a.allow_host)
    refused = []
    for host in [urlsplit(a.url).hostname, *target.get("hosts", [])]:
        try:
            check_host(host)
        except HostNotAllowed:
            refused.append(host)
    if refused:
        sys.exit(f"Refusing: not a local address: {', '.join(map(str, refused))}. If you own it and mean to load test it, add "
                 + " ".join(f"--allow-host {h}" for h in refused))

    name = target.get("name") or urlsplit(a.url).hostname
    about = {"target": name, "where": where(a.url), "gate_url": target.get("gate_url"), "expect": a.expect,
             "pages": [{"scenario": name, "url": a.url}], "visitors": a.visitors, "ramp": a.ramp,
             "queue": target.get("queue"), "floodgate": target.get("floodgate")}
    print(f"Sending {a.visitors} visitors to {a.url} over {a.ramp:.0f}s ...", flush=True)
    with Run("flood", about, [name]) as run:
        results = [(name, flood(a.url, a.visitors, a.ramp, a.timeout, a.max_wait, a.expect, run.scenario(name)))]
        print("\nWhat visitors saw\n" + table(results))
        print("\nConnections per second (average during the rush / busiest second)\n" + rate_table(results))
        run.save(vars(a), results)


def info(_):
    defaults = build_parser().parse_args(["compare"])
    targets = {}
    for f in sorted(TARGETS.glob("*.json")):
        try:
            target = json.loads(f.read_text())
            targets[f.stem] = {**target, "where": where(target["url"])}
        except (ValueError, KeyError, TypeError) as e:
            targets[f.stem] = {"name": f.stem, "error": f"{type(e).__name__}: {e}"}
    gate_url, site_url = addresses(defaults)
    print(json.dumps({
        "defaults": {k: v for k, v in vars(defaults).items() if k != "run"}, "targets": targets, "pages": PAGES,
        "tune": {k: v for k, v in vars(build_parser().parse_args(["tune"])).items() if k != "run"},
        "scenarios": {k: dict(zip(("name", "stored_in", "join_limit", "protection"), v)) for k, v in SCENARIOS.items()},
        "site_url": site_url, "gate_url": gate_url, "expect": PAGE_MARK, "one_visitor": recall("one-visitor"),
        "worker_limits": recall("worker-limits"), "worker_counts": worker_counts(), "cores": os.cpu_count(),
        "memory_gb": round(os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") / 1024 ** 3), "worker_mb": WORKER_MB,
        "floodgate": floodgate_version(), "floodgate_path": str(ROOT),
    }))


CROWD = {"visitors": 1000, "ramp": 10, "timeout": 15, "max_wait": 300}


def crowd_options(defaults):
    crowd = argparse.ArgumentParser(add_help=False)
    crowd.add_argument("--visitors", type=int, default=defaults.get("visitors"))
    crowd.add_argument("--ramp", type=float, default=defaults.get("ramp"), help="seconds over which they arrive")
    crowd.add_argument("--timeout", type=float, default=defaults.get("timeout"), help="seconds before a visitor gives up on one request")
    crowd.add_argument("--max-wait", type=float, default=defaults.get("max_wait"), help="longest time to stay in line")
    return crowd


def setup_options(work_ms):
    setup = argparse.ArgumentParser(add_help=False)
    setup.add_argument("--host", default="127.0.0.1", help="address to listen on (0.0.0.0 for other machines)")
    setup.add_argument("--public-host", default="127.0.0.1", help="address visitors use, e.g. this Mac's LAN IP")
    setup.add_argument("--gate-host", default="", help="a second name for this machine, used for Floodgate")
    setup.add_argument("--site-workers", type=int, default=8)
    setup.add_argument("--gate-workers", type=int, default=8)
    setup.add_argument("--work-ms", type=int, default=work_ms, help="time each demo page takes")
    setup.add_argument("--slow-after", type=float, default=1, help="fast pages: seconds that 95%% of people must stay within")
    setup.add_argument("--never-after", type=float, default=2, help="fast pages: seconds that nobody may exceed")
    setup.add_argument("--slow-times", type=float, default=2, help="slow pages: the same as --slow-after, as a multiple of the page's best case")
    setup.add_argument("--never-times", type=float, default=4, help="slow pages: the same as --never-after, as a multiple of the page's best case")
    setup.add_argument("--rate", type=int, default=600, help="people let in per minute")
    setup.add_argument("--burst", type=int, default=10)
    setup.add_argument("--busy-at", type=int, default=60, help="new visitors a minute at which the busy-only pages start queuing")
    return setup


def build_parser():
    p = argparse.ArgumentParser(description="Floodgate before/after demo")
    p.add_argument("--detached", action="store_true", help="keep running after whatever started this has gone (used by the dashboard)")
    sub = p.add_subparsers(dest="cmd", required=True)

    setup = setup_options(500)

    t = sub.add_parser("tune", parents=[crowd_options(CROWD), setup_options(1000)])
    t.add_argument("--speeds", type=int, nargs="+", default=[50, 75, 100, 125], help="speeds to try, as a percentage of the server's limit")
    kind = lambda s: s if s == "cpu" else int(s)  # noqa: E731
    t.add_argument("--pages", type=kind, nargs="+", metavar="PAGE",
                   help="pages to tune in turn (instead of --work-ms): a delay in ms, 0 for the raw page, or cpu for one that uses the processor")
    t.set_defaults(run=tune)
    w = sub.add_parser("workers", parents=[setup_options(1000)])
    w.add_argument("--pages", type=kind, nargs=1, metavar="PAGE", help="the page to measure, as in tune")
    w.add_argument("--counts", type=int, nargs="+", default=worker_counts(), help="numbers of workers to try")
    w.set_defaults(run=workers, timeout=15)
    sub.add_parser("page", parents=[setup_options(1000)]).set_defaults(run=page, visitors=1, ramp=0)
    c = sub.add_parser("compare", parents=[crowd_options(CROWD), setup])
    c.add_argument("--only", nargs="+", choices=list(SCENARIOS), help="run just these scenarios")
    c.add_argument("--page", choices=list(PAGES), default="slow", help="what the demo page does")
    c.set_defaults(run=compare)
    s = sub.add_parser("serve", parents=[setup])
    s.add_argument("--backend", choices=["redis", "database", "lua"], default="redis")
    s.add_argument("--join-max", type=int, default=2000)
    s.set_defaults(run=serve)
    m = sub.add_parser("capacity", parents=[setup])
    m.add_argument("--backend", choices=["redis", "database", "lua"], default="lua")
    m.add_argument("--seconds", type=float, default=5, help="longest time for each step")
    m.set_defaults(run=capacity)
    f = sub.add_parser("flood", parents=[crowd_options({})])  # (ai) unset, so a target file can fill them in
    f.add_argument("url", nargs="?")
    f.add_argument("--target", help="a site described in targets/, by file name without .json")
    f.add_argument("--expect", help="text that proves the right page loaded")
    f.add_argument("--allow-host", action="append", default=[], metavar="HOST",
                   help="permit a host outside this network, e.g. your staging site (repeatable)")
    f.set_defaults(run=flood_cmd)
    sub.add_parser("info").set_defaults(run=info)
    return p


def main():
    def stop(*_):
        signal.signal(signal.SIGTERM, signal.SIG_IGN)  # (ai) don't interrupt our own clean-up
        sys.exit(143)

    signal.signal(signal.SIGTERM, stop)  # (ai) so stopping a test also stops the servers it started
    a = build_parser().parse_args()
    if a.detached:
        os.setsid()
    a.run(a)


if __name__ == "__main__":
    main()
