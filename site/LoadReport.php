<?php

namespace LoadReport;

use Closure;
use Illuminate\Database\Events\QueryExecuted;
use Illuminate\Http\Request;
use Illuminate\Redis\Events\CommandExecuted;
use Symfony\Component\HttpFoundation\Response;

/**
 * (ai) Tells a load test what each page cost, so it can say why a page is slow and not only that it is.
 * One file, so it can be added to another Laravel app: register it as the first global middleware.
 *
 * Off unless LOAD_REPORT_KEY is set, and silent unless the request carries that key in X-Load-Report-Key.
 * With the key, every page gets a Server-Timing header, and /load-report describes the server.
 * Written for PHP-FPM and PHP's built-in server, where every request starts a fresh app.
 */
final class LoadReport
{
    public function handle(Request $request, Closure $next): Response
    {
        $key = (string) config('load-report.key', env('LOAD_REPORT_KEY'));
        if ($key === '' || ! hash_equals($key, (string) $request->header('X-Load-Report-Key'))) {
            return $next($request);
        }
        if ($request->path() === 'load-report') {
            return response()->json(self::server())->header('Cache-Control', 'no-store');
        }

        // (ai) Starting PHP and Laravel comes before this point. It is nearly all computing, so it is reported on its own.
        $began = (float) $request->server('REQUEST_TIME_FLOAT');
        $boot = (microtime(true) - $began) * 1000;
        $cpu = self::cpu();
        $spent = (object) ['db' => 0.0, 'redis' => 0.0];
        app('events')->listen(QueryExecuted::class, static function (QueryExecuted $e) use ($spent): void {
            $spent->db += $e->time;
        });
        if (app()->bound('redis')) {
            app('redis')->enableEvents();
            app('events')->listen(CommandExecuted::class, static function (CommandExecuted $e) use ($spent): void {
                $spent->redis += $e->time;
            });
        }

        $response = $next($request);

        $costs = ['total' => (microtime(true) - $began) * 1000, 'boot' => $boot, 'cpu' => self::cpu() - $cpu, 'db' => $spent->db, 'redis' => $spent->redis];
        $response->headers->set('Server-Timing', implode(', ', array_map(
            static fn (string $name, float $ms): string => $name.';dur='.number_format($ms, 2, '.', ''), array_keys($costs), $costs)), false);
        $response->headers->set('X-Load-Report-Memory', (string) self::memory());

        return $response;
    }

    /** Processor time this worker has used so far, in milliseconds. */
    private static function cpu(): float
    {
        $u = getrusage();

        return ($u['ru_utime.tv_sec'] + $u['ru_stime.tv_sec']) * 1000 + ($u['ru_utime.tv_usec'] + $u['ru_stime.tv_usec']) / 1000;
    }

    /** The most memory this worker has used, in bytes. */
    private static function memory(): int
    {
        return getrusage()['ru_maxrss'] * (PHP_OS_FAMILY === 'Darwin' ? 1 : 1024); // (ai) macOS counts in bytes, Linux in kilobytes
    }

    /** What is the same for every page. Anything that can't be found out is null. */
    private static function server(): array
    {
        if (PHP_OS_FAMILY === 'Darwin') {
            $cores = (int) shell_exec('/usr/sbin/sysctl -n hw.ncpu');
            $memory = (int) shell_exec('/usr/sbin/sysctl -n hw.memsize');
        } else {
            $cores = preg_match_all('/^processor\s*:/m', (string) @file_get_contents('/proc/cpuinfo'));
            $memory = preg_match('/^MemTotal:\s+(\d+)/m', (string) @file_get_contents('/proc/meminfo'), $found) ? $found[1] * 1024 : 0;
        }

        return [
            'cores' => $cores ?: null,
            'memory' => $memory ?: null,
            'workers' => (int) getenv('PHP_CLI_SERVER_WORKERS') ?: null, // (ai) PHP-FPM doesn't tell a page how many workers there are
            'load' => sys_getloadavg()[0] ?? null,
            'php' => PHP_VERSION,
        ];
    }
}
