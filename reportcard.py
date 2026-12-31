#!/usr/bin/env python3
"""
(ai) Runs the report card's tests. The dashboard starts it; loadtest.py does the actual sending.

  run   Auto test every page of one site. The calibration site tries more and more PHP workers.
  gate  Find how fast Floodgate can let people in, for one calibration page and number of workers.

Settings come from the run's row in the dashboard's database, frozen when the run was made.
Each result is saved there as soon as it is known, so a stopped run keeps what it has.
"""

import argparse
import json
import math
import os
import signal
import sqlite3
import statistics
import sys
import threading
import time
from urllib.parse import urljoin, urlsplit

import loadtest as lt

RECOVER_SECONDS = 60  # (ai) how long a target site gets to catch up between surges
MOST_WAIT = 1800  # (ai) longest time to stay in a target's line when its admit rate wasn't entered


class Book:
    """The run's row in the dashboard's database, and its results."""

    def __init__(self, path, run_id):
        self.db = sqlite3.connect(path, timeout=30)
        self.db.row_factory = sqlite3.Row
        self.run_id = run_id
        row = self.db.execute("SELECT site_id, settings FROM runs WHERE id = ?", (run_id,)).fetchone()
        if not row:
            sys.exit(f"There is no run {run_id}.")
        self.site_id, self.settings = row["site_id"], json.loads(row["settings"])

    def add(self, table, **values):
        values = {k: json.dumps(v) if isinstance(v, (dict, list, tuple)) else v for k, v in values.items()}
        with self.db:
            self.db.execute(f"INSERT INTO {table} (run_id, {', '.join(values)}) VALUES (?{', ?' * len(values)})",
                            (self.run_id, *values.values()))

    def finish(self, state, error=""):
        with self.db:
            self.db.execute("UPDATE runs SET state = ?, error = ?, finished_at = ? WHERE id = ?", (state, error, time.time(), self.run_id))


def limits_for(baseline, rules):
    """95% within, and all within, in seconds. The longer of the fast and slow limits applies."""
    most = max(rules[0], rules[2] * baseline)
    return most, max(most, rules[1], rules[3] * baseline)


def halfway(passed, failed):
    return math.floor((passed + failed) / 2 + 0.5)


def judge(r, limits, baseline):
    """Why a surge fails the pass criteria. An empty list is a pass."""
    reasons, errors, response = [], sum(r["failures"].values()), r["response"]
    if errors:
        reasons.append({"what": "errors", "count": errors, "kinds": r["failures"]})
    if response["p95"] is not None and response["p95"] > limits[0]:
        reasons.append({"what": "most", "seconds": response["p95"], "limit": limits[0]})
    if response["longest"] is not None and response["longest"] > limits[1]:
        reasons.append({"what": "all", "seconds": response["longest"], "limit": limits[1]})
    slow = r["slow"]
    if slow["line"] > slow["line_of"] * lt.SLOW_SHARE:
        reasons.append({"what": "waiting page", "count": slow["line"], "limit": limits[0]})
    early, late = r["entry"]["early"], r["entry"]["late"]
    if late is not None and late - early > baseline / 2:  # (ai) falling behind while Floodgate lets people in at a steady speed
        reasons.append({"what": "rising", "from": early, "to": late})
    if r["unfinished"]:
        reasons.append({"what": "stopped", "count": r["unfinished"]})
    return reasons


def save_surge(book, page, workers, r, limits, baseline):
    reasons = judge(r, limits, baseline)
    book.add("surges", page_id=page["id"], workers=workers, visitors=r["visitors"], ok=not reasons, errors=sum(r["failures"].values()),
             p95=r["response"]["p95"], longest=r["response"]["longest"], waited=r["saw_waiting_page"], last_in=r["last_in"],
             reasons=reasons, detail={k: r[k] for k in ("got_in", "unfinished", "timeline", "line", "person", "per_second", "slow", "cost")}, at=time.time())
    print(f"{page['name']}, {workers} workers, {r['visitors']} visitors: {'passed' if not reasons else 'FAILED ' + json.dumps(reasons)}", flush=True)
    return not reasons


def about_page(s, page, url, workers):
    """What the dashboard's other page shows about the test in progress."""
    return {"target": s["name"], "where": lt.where(url), "expect": page["proof"], "pages": [{"scenario": page["name"], "url": url}],
            "visitors": s["goal"], "ramp": s["seconds"], "site_workers": workers, "queue": None}


def now_testing(run, page, workers, visitors):
    run.data["report"].update(page=page["name"], page_id=page["id"], workers=workers, visitors=visitors)
    return run.scenario(f"{visitors} visitors" + (f", {workers} workers" if workers else ""))


# --- the calibration site -------------------------------------------------------

def calibration_settings(s, page):
    a = lt.build_parser().parse_args(["tune"])
    a.visitors, a.ramp, a.pattern = s["goal"], s["seconds"], s["pattern"]
    a.slow_after, a.never_after, a.slow_times, a.never_times = s["rules"]
    a.baseline = s["baselines"].get(str(page["id"]))
    return lt.for_page(a, page["key"] if page["key"] == "cpu" else int(page["key"]))


def calibration_page(book, run, page):
    """More visitors after a pass, more workers after a failure, and never back to fewer visitors."""
    s, a, step, baseline, limits = book.settings, calibration_settings(book.settings, page), 0, None, None
    path = lt.PAGES[a.page]["open"]
    a.only = ["before"]
    for workers in s["workers"]:
        a.site_workers = workers
        now_testing(run, page, workers, s["sizes"][step])
        with lt.Servers(a, "redis", 2000) as servers:
            if limits is None:
                one = lt.one_visitor(servers, a)
                measured = one["warm"]["whole"]
                baseline = a.baseline or measured
                limits = limits_for(baseline, s["rules"])
                a.timeout = max(a.timeout, limits[1] + 5)
                book.add("page_results", page_id=page["id"], status="tested", note="", baseline=measured, limits_from=baseline, limits=limits,
                         cost=one["warm"]["cost"], server=one["server"])
            while step < len(s["sizes"]):
                visitors = s["sizes"][step]
                r = lt.flood(servers.site_url + path, visitors, s["seconds"], a.timeout, a.max_wait, tick=now_testing(run, page, workers, visitors),
                             too_slow=limits, key=servers.key, pattern=s["pattern"])
                if not save_surge(book, page, workers, r, limits, baseline):
                    break
                step += 1
        if step == len(s["sizes"]):
            return


# --- a target site ----------------------------------------------------------------

def alone(url, page):
    """One visitor with nobody else there. Returns what happened and the seconds the page took."""
    v = lt.Visitor(url, time.monotonic(), 60, RECOVER_SECONDS, page["proof"], threading.Event())
    v.run()  # (ai) here, not in a thread: there is only one
    r = v.result
    return v, r["done_at"] - (r["admitted_at"] or r["arrived"])


def recovered(url, page, baseline):
    """Wait until the site answers one visitor normally again, so one surge doesn't spoil the next."""
    until = time.monotonic() + RECOVER_SECONDS
    time.sleep(1)
    while time.monotonic() < until:
        v, took = alone(url, page)
        if v.result["ok"] and took <= max(1.5 * baseline, baseline + 0.25):
            return True
        time.sleep(1)
    return False


def target_page(book, run, page):
    """More visitors until the first failure, then once halfway between the largest pass and that failure."""
    s, workers = book.settings, book.settings["workers"][0]
    result = lambda status, note="", **more: book.add("page_results", page_id=page["id"], status=status, note=note, **more)  # noqa: E731
    if page["signed"]:
        return result("skipped", "Test accounts are not set up for this site yet.")
    url = urljoin(s["address"], page["path"])
    now_testing(run, page, workers, 1)
    first, _ = alone(url, page)  # (ai) wakes the page up, and shows whether it can be opened at all
    if not first.result["ok"]:
        return result("failed", f"The page did not open for one visitor: {first.result['why']}.")
    tries = [alone(url, page) for _ in range(3)]
    good = [(v, took) for v, took in tries if v.result["ok"]]
    if len(good) < len(tries):
        why = next(v.result["why"] for v, _ in tries if not v.result["ok"])
        return result("failed", f"The page did not open every time for one visitor: {why}.")
    measured = statistics.median(took for _, took in good)
    baseline = s["baselines"].get(str(page["id"])) or measured
    limits = limits_for(baseline, s["rules"])
    timeout = max(15, limits[1] + 5)
    result("tested", baseline=measured, limits_from=baseline, limits=limits, cost=lt.typical_cost([v.cost for v, _ in good]))

    def surge(visitors):
        max_wait = 1.5 * visitors / page["admits"] * 60 + 120 if page["admits"] else MOST_WAIT
        # (ai) Without a line everyone has an answer within seconds. With one, a failure settles it, and the rest needn't wait.
        r = lt.flood(url, visitors, s["seconds"], timeout, max_wait, page["proof"], now_testing(run, page, workers, visitors),
                     until=lambda now: now["waiting"] and (now["failed"] or now["stuck"]), too_slow=limits, pattern=s["pattern"])
        return save_surge(book, page, workers, r, limits, baseline)

    passed, failed = 0, None
    for visitors in s["sizes"]:
        if not surge(visitors):
            failed = visitors
            break
        passed = visitors
        recovered(url, page, baseline)
    if failed is None:
        return
    ready = recovered(url, page, baseline)
    between = halfway(passed, failed)
    if passed and passed < between < failed:
        if ready:
            surge(between)
            recovered(url, page, baseline)
        else:
            with book.db:
                book.db.execute("UPDATE page_results SET note = ? WHERE run_id = ? AND page_id = ?",
                                (f"The site had not recovered {RECOVER_SECONDS} seconds after the failure, so the halfway test was skipped.", book.run_id, page["id"]))


# --- commands ---------------------------------------------------------------------

@lt.contextlib.contextmanager
def recorded(book, command, about):
    """Hold the one-test-at-a-time lock, and note in the database how a run ended."""
    with lt.Run(command, about) as run:
        run.data["report"] = {"run": book.run_id, "site": book.site_id}
        yield run


def run_all(a, book):
    s = book.settings
    # (ai) Only addresses the person confirmed for this run. loadtest.py refuses every other public one.
    lt.ALLOWED_HOSTS.update(h.lower() for h in a.allow_host)
    try:
        with recorded(book, "report", {"target": s["name"]}) as run:
            for i, page in enumerate(s["pages"]):
                url = urljoin(s["address"], page["path"]) if s["address"] else ""
                run.data["report"].update(at=i + 1, of=len(s["pages"]))
                with run.part(about_page(s, page, url, s["workers"][0]), []):
                    try:
                        (target_page if s["address"] else calibration_page)(book, run, page)
                    except RuntimeError as e:  # (ai) one page that can't be measured shouldn't cost us the others
                        print(f"{page['name']}: {e}", flush=True)
                        book.add("page_results", page_id=page["id"], status="failed", note=str(e))
    except KeyboardInterrupt:
        book.finish("stopped")
        raise
    except SystemExit as e:
        book.finish("stopped" if e.code == 143 else "failed", "" if e.code == 143 else str(e.code))
        raise
    except BaseException as e:
        book.finish("failed", f"{type(e).__name__}: {e}")
        raise
    book.finish("done")


def gate(a, book):
    page = next((p for p in book.settings["pages"] if p["id"] == a.page), None)
    if not page or not page.get("key"):
        sys.exit("Floodgate can only be tested this way on the calibration site.")
    settings = calibration_settings(book.settings, page)
    settings.site_workers = a.workers
    with recorded(book, "report-gate", {}) as run:
        run.data["report"].update(page=page["name"], page_id=page["id"], workers=a.workers, visitors=book.settings["goal"])
        found = lt.tune_page(settings, run)
        best = found["recommended"]
        book.add("gate_tests", page_id=page["id"], workers=a.workers, needed=bool(found["needs_queue"]), rate=best and best["rate"],
                 seconds=best and (best["clears"] if best["unfinished"] else best["last_in"]), complete=bool(best and not best["unfinished"]),
                 detail=found, at=time.time())


def main():
    def stop(*_):
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        sys.exit(143)

    p = argparse.ArgumentParser(description="Runs the report card's tests")
    p.add_argument("--detached", action="store_true")
    sub = p.add_subparsers(dest="cmd", required=True)
    for name, does in (("run", run_all), ("gate", gate)):
        c = sub.add_parser(name)
        c.add_argument("--db", required=True)
        c.add_argument("--run", type=int, required=True)
        c.set_defaults(does=does)
        if name == "run":
            c.add_argument("--allow-host", action="append", default=[])
        else:
            c.add_argument("--page", type=int, required=True)
            c.add_argument("--workers", type=int, required=True)
    signal.signal(signal.SIGTERM, stop)
    a = p.parse_args()
    if a.detached:
        os.setsid()
    a.does(a, Book(a.db, a.run))


if __name__ == "__main__":
    main()
