<?php

// (ai) Runs the unmodified Floodgate app under PHP's built-in server and records where each
// request's time went, one JSON line per request. Started by loadtest.py with cwd = public/.

use Illuminate\Contracts\Foundation\Application;
use Illuminate\Database\Events\QueryExecuted;
use Illuminate\Database\Events\TransactionCommitted;
use Illuminate\Database\Events\TransactionCommitting;
use Illuminate\Database\Events\TransactionRolledBack;
use Illuminate\Http\Request;
use Illuminate\Redis\Events\CommandExecuted;

$path = (string) parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH);
if ($path !== '/' && is_file(getcwd().$path)) {
    return false;
}

$cpu = static function (): float {
    $u = getrusage();

    return ($u['ru_utime.tv_sec'] + $u['ru_stime.tv_sec']) * 1000 + ($u['ru_utime.tv_usec'] + $u['ru_stime.tv_usec']) / 1000;
};

$m = (object) ['db' => 0.0, 'queries' => 0, 'db_failed' => 0, 'redis' => 0.0, 'commands' => 0, 'pending' => null, 'commit' => null];
$cpuStart = $cpu();

register_shutdown_function(static function () use ($m, $cpu, $cpuStart, $path): void {
    $last = basename($path);
    file_put_contents(getenv('DEMO_METRICS_DIR').'/'.getmypid().'.jsonl', json_encode([
        'at' => $_SERVER['REQUEST_TIME_FLOAT'],
        'kind' => match (true) {
            ! str_starts_with($path, '/floodgate/') => 'other',
            $last === 'status', $last === 'pass' => $last,
            str_contains($path, '.well-known') => 'health',
            default => 'join',
        },
        'code' => http_response_code(),
        'total' => (microtime(true) - $_SERVER['REQUEST_TIME_FLOAT']) * 1000,
        'cpu' => $cpu() - $cpuStart,
        'db' => $m->db,
        'queries' => $m->queries,
        'db_failed' => $m->db_failed + ($m->pending !== null ? 1 : 0),
        'redis' => $m->redis,
        'commands' => $m->commands,
    ])."\n", FILE_APPEND);
});

require getcwd().'/../vendor/autoload.php';

/** @var Application $app */
$app = require getcwd().'/../bootstrap/app.php';

$app->booted(static function (Application $app) use ($m): void {
    $app['db']->connection()->beforeExecuting(static function () use ($m): void {
        $m->pending = microtime(true);
        $m->queries++;
    });
    $events = $app['events'];
    $events->listen(QueryExecuted::class, static function (QueryExecuted $e) use ($m): void {
        $m->db += $e->time;
        $m->pending = null;
    });
    // (ai) A commit is where SQLite writes to disk, and it isn't reported as a query.
    $events->listen(TransactionCommitting::class, static function () use ($m): void {
        $m->commit = microtime(true);
    });
    $events->listen(TransactionCommitted::class, static function () use ($m): void {
        $m->db += $m->commit !== null ? (microtime(true) - $m->commit) * 1000 : 0;
        $m->commit = null;
    });
    // (ai) A query that never reported finishing has failed, for example "database is locked".
    $events->listen(TransactionRolledBack::class, static function () use ($m): void {
        if ($m->pending !== null) {
            $m->db += (microtime(true) - $m->pending) * 1000;
            $m->db_failed++;
            $m->pending = null;
        }
    });
    $app['redis']->enableEvents();
    $events->listen(CommandExecuted::class, static function (CommandExecuted $e) use ($m): void {
        $m->redis += $e->time;
        $m->commands++;
    });
});

$app->handleRequest(Request::capture());
