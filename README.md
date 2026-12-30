# Floodgate before/after demo

Sends a sudden rush of visitors at a deliberately slow site, with and without Floodgate in front, and compares what
visitors get. For local demos only.

**Goal: 1,000 visitors within 10 seconds, and none of them sees an error.** Waiting in line is fine; dropped connections,
timeouts, 429s and 5xx pages are not.

- `site/`: a tiny Laravel app using the real adapter, with the test pages listed below.
- `loadtest.py`: starts both apps, sends the visitors, prints the results. Python standard library only.
- `targets/`: one settings file per site to test.
- `dashboard/`: a command center for starting tests and comparing results in a browser.
- `gate.php`: runs Floodgate unchanged and records where each request's time went.
- `seed.php`: creates the demo account and queue.

It uses its own settings and a throwaway SQLite database for every run, so your `.env` and local data are not touched.
On Redis it uses database 14 with its own prefix.

## Setup

Needs Redis on port 6379, Herd's PHP 8.6 or newer (set `PHP=/path/to/php` to use another), and the Floodgate repo at
`../floodgate/floodgate` (the last folder's name may have something in front of `floodgate`). If it lives elsewhere, set
`FLOODGATE_PATH` and change the adapter path in `site/composer.json`. Floodgate is still on Laravel 12, which doesn't run on PHP 8.6, so it
is started with Herd's PHP 8.4. Set `FLOODGATE_PHP` to use another.

```bash
composer install --working-dir=../floodgate/floodgate
composer install --working-dir=site
```

Every saved result records which Floodgate commit it measured.

## Time the page for one visitor

```bash
python3 loadtest.py page --work-ms 1000
```

The best case, with nobody else there: the first visit after a restart, a warm visit, the built-in delay, and the raw page with no
delay. It measures until the page starts to arrive and until all of it has, not the time a browser takes to draw it. `tune` and
`compare` measure this too, before the crowd arrives, and save it with their results.

## Find the best Floodgate speed

```bash
python3 loadtest.py tune
```

Answers one question: for this page and this server, how fast can Floodgate let people in before anyone sees an error? The page always
takes 1 second (`--work-ms`), however busy the server is. It takes several minutes, longer if the full-size check has to be repeated:

1. Measures how many pages a second the server really delivers.
2. Sends the full surge with no protection, for comparison.
3. Tries Floodgate at 50, 75, 100 and 125% of that limit (`--speeds`), with a crowd that takes about 45 seconds to let in.
   The first error stops a trial, and faster speeds are then skipped.
4. Takes the fastest speed that held, less 10%, and confirms it with everyone. If that fails it slows down and tries again. Everyone
   arrives, but if the line has moved for 3 minutes without an error the check stops, and the time for the rest is calculated.

A page can be too slow without an error. 95% of people may look at a blank screen for at most 1 second (`--slow-after`), and nobody for
more than 2 (`--never-after`). For slow pages the limits are 2 and 4 times the page's best case (`--slow-times`, `--never-times`);
whichever is longer applies. Time in line doesn't count; time before the line appears does.

A speed also fails if anyone sees an error, **or if pages keep getting slower**: a site that falls behind slowly only shows errors in a
longer rush. Each run also checks Floodgate itself: people get places in the order they join, are let in in that order and at the
speed set, and nobody skips the line.

`python3 loadtest.py workers --pages cpu` measures only the limit, for several numbers of workers, in under 2 minutes. `cpu` is a page
that keeps the processor busy, so extra workers stop helping once every core is in use. The other pages only wait.

`--pages 0 500 1000 cpu` tunes several pages in turn (0 is the raw page). Steps 3 and 4 are skipped for a page that takes the whole
surge without a queue.

The answer is for this page on this machine. Another server needs its own run.

## Step 1: one machine

```bash
python3 loadtest.py compare
```

1,000 visitors arrive over 10 seconds. The site handles 16 pages a second (8 workers, half a second a page) and the queue
lets in 600 a minute. The scenarios run one at a time, up to about 100 seconds each, so they don't slow each other down.

A queue scenario meets the goal with 1000/1000 got in and no failures. That shows the queue works, not that your own site can take the load.

- `--only database redis lua` runs just those scenarios (`before`, `limit60`, `database`, `redis`, `lua`, `busy`).
- `--page redis` tests a different kind of page (see below). The default is `slow`.
- `--visitors 40 --ramp 1` is a quick check.
- `--rate`, `--burst`, `--busy-at`, `--site-workers`, `--work-ms` change the queue and the site.

Only one test can run at a time.

### The test pages

| `--page` | What it does | No queue | Always queue | Queue only when busy |
|---|---|---|---|---|
| `nothing` | no work | `/fast` | `/fast/protected` | `/fast/busy` |
| `slow` | holds a worker for half a second | `/open` | `/protected` | `/busy` |
| `redis` | 20 Redis commands | `/redis` | `/redis/protected` | `/redis/busy` |
| `database` | one write and one read, in SQLite | `/database` | `/database/protected` | `/database/busy` |
| `cpu` | a fixed amount of processor work, about half a second on a 12-core Mac | `/cpu` | `/cpu/protected` | `/cpu/busy` |

"Queue only when busy" sends nobody to Floodgate until 60 new visitors a minute arrive (`--busy-at`).
How Floodgate stores the line (database, Redis, Redis + Lua) is a separate choice, made by the scenario and not by the page.

### How much can this machine handle?

```bash
python3 loadtest.py capacity
```

Asks for pages as fast as they are answered, with no deliberate pause (`/fast`), and does the same to Floodgate's join page.
Takes under a minute. The first row is a plain file: if a Laravel row comes close to it, the test itself is the limit.

## Step 2: flood from a second machine

On this Mac, using its network address (`ipconfig getifaddr en0`) and its `.local` name (`scutil --get LocalHostName`):

```bash
python3 loadtest.py serve --host 0.0.0.0 --public-host <address> --gate-host <name>.local
```

Allow incoming connections if macOS asks. This opens the demo to your whole network until you press Ctrl+C.
Copy `loadtest.py` to the other machine (Mac or Linux) and run:

```bash
python3 loadtest.py flood http://<address>:8802/open
python3 loadtest.py flood http://<address>:8802/protected
```

The two names must differ: Floodgate ignores ports when it decides whether a return address is its own.

`flood` refuses hosts outside this machine and its network, even when redirected to one. For a staging site you own, add
`--allow-host` for the site and for its Floodgate address.

## Testing another site

Add a file to `targets/`, for example `targets/my-site-staging.json`:

```json
{
    "name": "My site, staging",
    "url": "https://staging.example.com/some-page",
    "expect": "text that is always on that page",
    "visitors": 100,
    "ramp": 10,
    "hosts": ["queue.example.com"],
    "gate_url": "https://queue.example.com",
    "queue": { "rate": 600, "burst": 10 }
}
```

```bash
python3 loadtest.py flood --target my-site-staging --allow-host staging.example.com --allow-host queue.example.com
```

- Only `url` and `expect` are required. A visitor counts as in only if the page contains `expect`.
- `hosts` lists any other hosts visitors are sent to, such as Floodgate.
- `gate_url` and `queue` are only shown in the dashboard. They don't change the queue.
- **Only add sites you own, and never production.** A settings file is not permission: a public host needs `--allow-host` every time.

## 40-Day Smite, the command center

```bash
composer install --working-dir=dashboard
cp dashboard/.env.example dashboard/.env
mkdir -p dashboard/storage/framework/{views,sessions,cache/data} dashboard/storage/logs
php dashboard/artisan key:generate
touch dashboard/database/database.sqlite
php dashboard/artisan migrate
npm install --prefix dashboard
npm run build --prefix dashboard
cd dashboard && herd link loadtest --isolate=8.6
```

Then open http://loadtest.test. The report card shows how many visitors each page of a site handles, what failed first, and how long
until everyone is served. The calibration site is built in and is tested with 1, 2, 4 and up to 256 PHP workers. Add your own sites as
target sites; their results are never mixed. A target is tested as it is, and its PHP worker count is only needed for the forecast.
A public address asks for confirmation before every test.

- Auto test goes through 10, 25, 50, 100, 250, 500 and 1,000 visitors. On a target it stops at the first failure and tries one
  surge halfway. On the calibration site it doubles the workers after a failure.
- Every run is saved in `dashboard/database/database.sqlite`, which git ignores, with the settings it used. A run with a comment is a
  snapshot. Limits come from the starting point's baseline, so they stay the same as a page gets faster.
- Tests run in the background (`reportcard.py`), so closing the page doesn't stop them.
- The page is `dashboard/resources/js/`, built from `mockups/report-card-v2`. Run `npm run build` after changing it.
- The earlier page, with single tests and comparisons, is at http://loadtest.test/tests.

It has no login, so don't share it outside this Mac.

Checks: `/usr/bin/python3 -m unittest discover tests` and `npm test --prefix dashboard`. Don't run them during a load test.

## What a page costs

`site/LoadReport.php` lets a site say why a page is slow. With the right key, every page carries a `Server-Timing` header (total,
start-up, processor, database and Redis time) and the worker's memory, and `/load-report` gives the server's cores, memory, workers
and load. It is off unless `LOAD_REPORT_KEY` is set, and without the matching `X-Load-Report-Key` header it gives nothing away.
`loadtest.py` makes a new key each time it starts the servers. The dashboard shows the cost in each row and uses it to work out
how many workers the machine can run. Not covered yet: calls to outside services, and `flood` against other sites.

## Reading the results

- **Longest blank wait:** how long a visitor stared at a loading browser. Time on the waiting page is not counted.
- **Connections per second:** each request opens its own connection, so the two are the same here. Real browsers reuse
  connections, so compare production by requests per second. "Slow pages delivered" is the average until the last visitor got in.
- **Waiting for lock:** time not spent in the database, Redis or on CPU. Nearly all of it is Laravel's lock, which sleeps
  250 ms before each retry. The `lua` scenario doesn't use that lock.
- **Local numbers show behaviour, not production capacity.** PHP's built-in server and SQLite are not what a hosting service runs.
