<?php

namespace App;

use Illuminate\Support\Facades\Process;
use RuntimeException;

/** (ai) Starts, stops and reads loadtest.py. The script does all the work; this only talks to it. */
class LoadTest
{
    private string $root;

    private string $run;

    public function __construct()
    {
        $this->root = dirname(base_path());
        $this->run = $this->root.'/.run';
    }

    /** The settings, scenarios and targets the script offers. */
    public function info(): array
    {
        $result = Process::path($this->root)->timeout(15)->run($this->command(['info']));
        if (! $result->successful()) {
            throw new RuntimeException(trim($result->errorOutput()) ?: 'loadtest.py info failed.');
        }

        return json_decode($result->output(), true, flags: JSON_THROW_ON_ERROR);
    }

    /** What is happening now, or how the last test ended. */
    public function state(): array
    {
        $running = $this->isRunning();
        $live = is_file($this->run.'/live.json') ? json_decode((string) file_get_contents($this->run.'/live.json'), true) : null;
        if ($live && ! $running && $live['state'] === 'running') {
            $live['state'] = 'failed';
            $live['error'] = 'The test ended without cleaning up. Ports 8801 and 8802 may still be in use.';
        }

        return ['running' => $running, 'live' => $live, 'now' => microtime(true)];
    }

    /** @param  list<string>  $arguments  Already validated. Includes --allow-host only for addresses the person confirmed for this one run. */
    public function start(array $arguments, string $script = 'loadtest.py'): void
    {
        if ($this->isRunning()) {
            throw new RuntimeException('A test is already running.');
        }

        is_dir($this->run) || mkdir($this->run, 0755, true);
        $log = $this->run.'/dashboard.log';
        $line = implode(' ', array_map('escapeshellarg', $this->command(['--detached', ...$arguments], $script)));
        // (ai) The brackets matter: without them the background shell keeps our output open and exec() waits for the whole test.
        exec('(cd '.escapeshellarg($this->root).' && exec '.$line.') > '.escapeshellarg($log).' 2>&1 < /dev/null &');

        // (ai) A test holds the lock from its first moment. No lock soon after means it refused to start.
        for ($i = 0; $i < 30; $i++) {
            usleep(100_000);
            if ($this->isRunning()) {
                return;
            }
        }
        throw new RuntimeException(trim((string) file_get_contents($log)) ?: 'The test did not start.');
    }

    public function stop(): void
    {
        $live = $this->state();
        // (ai) Only signal the process while the lock is held, so an old number can't hit something else.
        if (! $live['running'] || empty($live['live']['pid'])) {
            throw new RuntimeException('No test is running.');
        }
        posix_kill((int) $live['live']['pid'], SIGTERM);
    }

    /** Saved results, newest first, without the bulky parts. */
    public function results(): array
    {
        $files = glob($this->run.'/results-*.json') ?: [];
        rsort($files, SORT_NATURAL);

        return array_values(array_filter(array_map(function (string $file): ?array {
            $data = json_decode((string) file_get_contents($file), true);
            if (! is_array($data) || ! is_array($data['results'] ?? null)) {
                return null;
            }

            return [
                'file' => basename($file),
                'saved' => (int) substr(basename($file), strlen('results-')),
                'target' => $data['about']['target'] ?? 'Sample site',
                'page' => $data['about']['page'] ?? $data['settings']['page'] ?? null,
                'visitors' => $data['settings']['visitors'] ?? null,
                'ramp' => $data['settings']['ramp'] ?? null,
                'setups' => count($data['results']),
                'all_in' => count(array_filter($data['results'], fn (array $r): bool => $r['got_in'] === $r['visitors'])),
            ];
        }, $files)));
    }

    /** Finished tuning runs, newest first. */
    public function tunes(): array
    {
        $files = array_map('basename', glob($this->run.'/tune-*.json') ?: []);
        rsort($files, SORT_NATURAL);

        return array_values(array_filter(array_map(function (string $file): ?array {
            $data = json_decode((string) $this->result($file), true) ?: [];
            // (ai) That page compares runs with even arrivals only. The report card keeps the others.
            if (($data['settings']['pattern'] ?? 'even') !== 'even') {
                return null;
            }

            return [
                'file' => $file,
                'saved' => (int) substr($file, strlen('tune-')),
                'visitors' => $data['settings']['visitors'] ?? null,
                'ramp' => $data['settings']['ramp'] ?? null,
                'page' => ($data['settings']['page'] ?? null) === 'cpu' ? 'cpu' : ($data['settings']['work_ms'] ?? null),
                'site_workers' => $data['settings']['site_workers'] ?? null,
                'slow_after' => $data['settings']['slow_after'] ?? null,
                'never_after' => $data['settings']['never_after'] ?? null,
                'slow_times' => $data['settings']['slow_times'] ?? null,
                'never_times' => $data['settings']['never_times'] ?? null,
                'tune' => $data['tune'] ?? null,
                'one_visitor' => $data['about']['one_visitor'] ?? null,
            ];
        }, $files)));
    }

    public function result(string $file): ?string
    {
        $path = $this->run.'/'.$file;

        return preg_match('/^(results|tune)-\d+\.json$/', $file) === 1 && is_file($path) ? (string) file_get_contents($path) : null;
    }

    private function isRunning(): bool
    {
        $file = $this->run.'/run.lock';
        if (! is_file($file) || ! ($handle = fopen($file, 'r'))) {
            return false;
        }
        $free = flock($handle, LOCK_SH | LOCK_NB);
        fclose($handle);

        return ! $free;
    }

    /** @return list<string> */
    private function command(array $arguments, string $script = 'loadtest.py'): array
    {
        // (ai) A clean environment: this app's own APP_KEY, SESSION_DRIVER and so on must not reach the servers under test.
        $user = posix_getpwuid(posix_geteuid());

        return ['/usr/bin/env', '-i', 'HOME='.$user['dir'], 'USER='.$user['name'], 'PATH=/usr/bin:/bin:/usr/sbin:/sbin',
            '/usr/bin/python3', $this->root.'/'.$script, ...$arguments];
    }
}
