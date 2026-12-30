<?php

namespace App;

use Illuminate\Support\Collection;
use Illuminate\Support\Facades\DB;
use RuntimeException;

/** (ai) The report card's sites, runs and results. reportcard.py adds the results; everything else is written here. */
class ReportCard
{
    private const SIZES = [10, 25, 50, 100, 250, 500, 1000];

    public function __construct(private LoadTest $test) {}

    /** Everything the page shows. */
    public function all(): array
    {
        $this->closeAbandoned();
        $results = DB::table('page_results')->orderBy('id')->get()->groupBy('run_id');
        // (ai) Without the bulky detail, which stays in the database.
        $surges = DB::table('surges')->orderBy('visitors')->orderBy('id')
            ->select(['run_id', 'page_id', 'workers', 'visitors', 'ok', 'errors', 'p95', 'longest', 'waited', 'last_in', 'reasons'])
            // (ai) The forecast reads the server's real speed from surges that were too much for it.
            ->selectRaw("case when ok = 0 and waited = 0 then json_extract(detail, '$.timeline') end as timeline")->get()->groupBy('run_id');
        $gates = DB::table('gate_tests')->orderBy('id')
            ->get(['run_id', 'page_id', 'workers', 'needed', 'rate', 'seconds', 'complete', 'at'])->groupBy('run_id');
        $runs = DB::table('runs')->orderByDesc('id')->get()->map(fn (object $run): array => [
            ...$this->row($run, ['settings']),
            'results' => ($results[$run->id] ?? collect())->map(fn (object $r): array => $this->row($r, ['limits', 'cost', 'server']))->all(),
            'surges' => ($surges[$run->id] ?? collect())->map(fn (object $r): array => $this->row($r, ['reasons', 'timeline']))->all(),
            'gates' => ($gates[$run->id] ?? collect())->map(fn (object $r): array => (array) $r)->all(),
        ])->groupBy('site_id');
        $pages = DB::table('pages')->orderBy('id')->get()->groupBy('site_id');

        return DB::table('sites')->orderBy('id')->get()->map(fn (object $site): array => [
            ...$this->row($site, ['settings']),
            'start_run_id' => $this->startOf($site)?->id,
            'public' => $site->address !== '' && ! self::isLocal((string) parse_url($site->address, PHP_URL_HOST)),
            'pages' => ($pages[$site->id] ?? collect())->map(fn (object $page): array => (array) $page)->all(),
            'runs' => ($runs[$site->id] ?? collect())->values()->all(),
        ])->all();
    }

    /** Makes a run with its settings frozen, and starts it. */
    public function start(object $site, string $pattern): int
    {
        $settings = json_decode($site->settings, true);
        $pages = DB::table('pages')->where('site_id', $site->id)->where('removed', false)->orderBy('id')
            ->get(['id', 'name', 'path', 'key', 'proof', 'signed', 'admits']);
        if ($pages->isEmpty()) {
            throw new RuntimeException('Add a page first.');
        }
        if ($blank = $pages->first(fn (object $page): bool => $page->proof === '')) {
            throw new RuntimeException("Enter the text that proves {$blank->path} loaded.");
        }
        if ($this->test->state()['running']) {
            throw new RuntimeException('A test is already running.');
        }

        $start = $this->startOf($site);
        $run = DB::table('runs')->insertGetId([
            'site_id' => $site->id, 'from_run_id' => $start?->id, 'started_at' => microtime(true), 'state' => 'running',
            'settings' => json_encode([
                'name' => $site->name, 'address' => $site->address, 'goal' => $settings['goal'], 'seconds' => $settings['seconds'],
                'pattern' => $pattern, 'rules' => $settings['rules'], 'sizes' => self::sizes($settings['goal']),
                // (ai) 0: not entered, so nothing is forecast
                'workers' => $site->kind === 'target' ? [$settings['workers'] ?? 0] : self::doubling($settings['workers']),
                'pages' => $pages->all(), 'baselines' => (object) $this->baselines($pages, $start),
            ]),
        ]);
        if (! $start) {
            DB::table('runs')->where('id', $run)->update(['from_run_id' => $run]); // (ai) the first run sets its own limits
        }

        $hosts = $site->kind === 'target' ? [parse_url($site->address, PHP_URL_HOST), ...$settings['hosts']] : [];
        $allow = collect($hosts)->reject(fn (string $host): bool => self::isLocal($host))->flatMap(fn (string $host): array => ['--allow-host', $host])->all();
        try {
            $this->test->start(['run', '--db', $this->database(), '--run', (string) $run, ...$allow], 'reportcard.py');
        } catch (RuntimeException $e) {
            // (ai) A run with nothing to send can be over before its lock is noticed.
            if (DB::table('runs')->where('id', $run)->value('state') === 'running') {
                DB::table('runs')->where('id', $run)->delete();
                throw $e;
            }
        }

        return $run;
    }

    /** Tests one calibration page behind Floodgate, with the settings of an existing run. */
    public function startGate(object $run, int $page, int $workers): void
    {
        $this->test->start(['gate', '--db', $this->database(), '--run', (string) $run->id, '--page', (string) $page, '--workers', (string) $workers], 'reportcard.py');
    }

    /** The surges of an Auto test, up to the goal. app.jsx shows the same list. */
    public static function sizes(int $goal): array
    {
        $sizes = array_values(array_filter(self::SIZES, fn (int $n): bool => $n < $goal));
        for ($n = 2000; $n < $goal; $n *= 2) {
            $sizes[] = $n;
        }

        return [...$sizes, $goal];
    }

    public static function doubling(int $most): array
    {
        for ($n = 1, $counts = []; $n <= $most; $n *= 2) {
            $counts[] = $n;
        }

        return $counts;
    }

    /** The same addresses loadtest.py accepts without being told to. */
    public static function isLocal(string $host): bool
    {
        $host = strtolower($host);
        if ($host === 'localhost' || preg_match('/\.(localhost|test|local)$/', $host)) {
            return true;
        }

        return filter_var($host, FILTER_VALIDATE_IP) !== false
            && filter_var($host, FILTER_VALIDATE_IP, FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE) === false;
    }

    /** The chosen starting point, or else the first finished run. */
    private function startOf(object $site): ?object
    {
        $runs = DB::table('runs')->where('site_id', $site->id)->where('state', 'done');

        return $site->start_run_id ? $runs->where('id', $site->start_run_id)->first() : $runs->orderBy('id')->first();
    }

    /** Each page's baseline from the starting point. A page added later uses its own first result. */
    private function baselines(Collection $pages, ?object $start): array
    {
        if (! $start) {
            return [];
        }
        $found = [];
        foreach ($pages as $page) {
            $tested = DB::table('page_results')->where('page_id', $page->id)->where('status', 'tested')->orderBy('id');
            $found[$page->id] = (clone $tested)->where('run_id', $start->id)->value('baseline') ?? $tested->value('baseline');
        }

        return array_filter($found);
    }

    /** A run whose process is gone, for example after a restart, will never say how it ended. */
    private function closeAbandoned(): void
    {
        $open = DB::table('runs')->where('state', 'running')->where('started_at', '<', microtime(true) - 10);
        if ((clone $open)->exists() && ! $this->test->state()['running']) {
            $open->update(['state' => 'stopped', 'error' => 'The test ended without finishing.', 'finished_at' => microtime(true)]);
        }
    }

    private function database(): string
    {
        return DB::connection()->getDatabaseName();
    }

    private function row(object $row, array $json): array
    {
        $row = (array) $row;
        foreach ($json as $key) {
            $row[$key] = $row[$key] === null ? null : json_decode($row[$key], true);
        }

        return $row;
    }
}
