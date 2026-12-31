<?php

use App\LoadTest;
use App\ReportCard;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Route;
use Illuminate\Validation\Rule;

// --- the report card ---------------------------------------------------------

Route::view('/', 'report');
Route::get('/report', fn (ReportCard $card) => $card->all());

$find = fn (string $table, int $id): object => DB::table($table)->find($id) ?? abort(404);
$pageRules = ['path' => ['string', 'max:500', 'regex:/^\/(?!\/)\S*$/'], 'proof' => 'nullable|string|max:200', 'signed' => 'boolean', 'admits' => 'nullable|integer|between:1,1000000'];
$pathHelp = ['path.regex' => 'A page path starts with one slash and has no spaces, for example /login.'];
// (ai) A page is called after the last part of its path.
$pageName = fn (string $path): string => ucfirst(str_replace(['-', '_'], ' ', basename((string) parse_url($path, PHP_URL_PATH)))) ?: 'Home';

Route::post('/sites', function (Request $request) use ($pageName) {
    $in = $request->validate(['name' => 'required|string|max:80|unique:sites,name', 'address' => 'required|url:http,https|max:500']);
    $url = parse_url($in['address']);
    $path = ($url['path'] ?? '/').(isset($url['query']) ? '?'.$url['query'] : '');

    return DB::transaction(function () use ($in, $url, $path, $pageName): array {
        $id = DB::table('sites')->insertGetId([
            'name' => $in['name'], 'kind' => 'target', 'address' => $url['scheme'].'://'.$url['host'].(isset($url['port']) ? ':'.$url['port'] : ''),
            'settings' => json_encode(['goal' => 1000, 'seconds' => 10, 'workers' => null, 'rules' => [1, 2, 2, 4], 'hosts' => []]),
        ]);
        DB::table('pages')->insert(['site_id' => $id, 'name' => $pageName($path), 'path' => $path]);

        return ['id' => $id];
    });
});

Route::patch('/sites/{id}', function (Request $request, int $id) use ($find) {
    $site = $find('sites', $id);
    $in = $request->validate([
        'goal' => 'integer|between:1,3000', // (ai) loadtest.py raises macOS's open-file limit to 4,096
        'seconds' => 'integer|between:1,600',
        'workers' => $site->kind === 'target' ? 'nullable|integer|between:1,100000' : 'integer|between:1,256',
        'rules' => 'array|size:4',
        'rules.*' => 'numeric|between:0.1,120',
        'hosts' => 'array|max:10',
        'hosts.*' => ['string', 'max:200', 'regex:/^[A-Za-z0-9.-]+$/'],
        'address' => 'url:http,https|max:500',
        'start_run_id' => ['integer', Rule::exists('runs', 'id')->where('site_id', $id)->where('state', 'done')],
    ]);
    if (isset($in['rules']) && ($in['rules'][1] < $in['rules'][0] || $in['rules'][3] < $in['rules'][2])) {
        abort(422, 'The limit for all responses cannot be lower than the limit for 95% of them.');
    }
    $change = ['settings' => json_encode([...json_decode($site->settings, true), ...array_diff_key($in, ['address' => 0, 'start_run_id' => 0])])];
    if (isset($in['address']) && $site->kind === 'target') {
        $url = parse_url($in['address']);
        $change['address'] = $url['scheme'].'://'.$url['host'].(isset($url['port']) ? ':'.$url['port'] : '');
    }
    if (isset($in['start_run_id'])) {
        $change['start_run_id'] = $in['start_run_id'];
    }
    DB::table('sites')->where('id', $id)->update($change);

    return ['ok' => true];
})->whereNumber('id');

Route::post('/sites/{id}/pages', function (Request $request, int $id) use ($find, $pageRules, $pathHelp, $pageName) {
    abort_unless($find('sites', $id)->kind === 'target', 422, 'The calibration site has a fixed set of pages.');
    $in = $request->validate(['path' => ['required', ...$pageRules['path'], Rule::unique('pages', 'path')->where('site_id', $id)->where('removed', false)]], $pathHelp);

    return ['id' => DB::table('pages')->insertGetId(['site_id' => $id, 'path' => $in['path'], 'name' => $pageName($in['path'])])];
})->whereNumber('id');

Route::patch('/pages/{id}', function (Request $request, int $id) use ($find, $pageRules, $pathHelp) {
    $page = $find('pages', $id);
    abort_unless($find('sites', $page->site_id)->kind === 'target', 422, 'The calibration site has a fixed set of pages.');
    // (ai) Not the path: another path is another page, with its own results.
    $in = $request->validate(array_diff_key($pageRules, ['path' => 0]), $pathHelp);
    if (array_key_exists('proof', $in)) {
        $in['proof'] = trim((string) $in['proof']);
    }
    if ($in) {
        DB::table('pages')->where('id', $id)->update($in);
    }

    return ['ok' => true];
})->whereNumber('id');

Route::delete('/pages/{id}', function (int $id) use ($find) {
    abort_unless($find('sites', $find('pages', $id)->site_id)->kind === 'target', 422, 'The calibration site has a fixed set of pages.');
    DB::table('pages')->where('id', $id)->update(['removed' => true]); // (ai) its earlier results stay

    return ['ok' => true];
})->whereNumber('id');

Route::post('/sites/{id}/run', function (Request $request, ReportCard $card, int $id) use ($find) {
    $site = $find('sites', $id);
    $in = $request->validate(['pattern' => ['required', Rule::in(['even', 'random', 'wave', 'rush', 'once'])], 'confirmed' => 'nullable|string']);
    $host = strtolower((string) parse_url($site->address, PHP_URL_HOST));
    // (ai) Every test of a public address needs its own yes, for that address.
    if ($site->kind === 'target' && ! ReportCard::isLocal($host) && ($in['confirmed'] ?? '') !== $host) {
        abort(422, "Confirm that {$host} may be load tested.");
    }
    try {
        return ['id' => $card->start($site, $in['pattern'])];
    } catch (RuntimeException $e) {
        return response()->json(['message' => $e->getMessage()], 409);
    }
})->whereNumber('id');

Route::patch('/runs/{id}', function (Request $request, int $id) use ($find) {
    $find('runs', $id);
    $in = $request->validate(['comment' => 'present|nullable|string|max:200']);
    DB::table('runs')->where('id', $id)->update(['comment' => trim((string) $in['comment'])]);

    return ['ok' => true];
})->whereNumber('id');

Route::post('/runs/{id}/gate', function (Request $request, ReportCard $card, int $id) use ($find) {
    $run = $find('runs', $id);
    abort_unless($find('sites', $run->site_id)->kind === 'calibration', 422, 'Floodgate can only be switched on for the calibration site.');
    $settings = json_decode($run->settings, true);
    $in = $request->validate(['page' => ['required', 'integer', Rule::in(array_column($settings['pages'], 'id'))], 'workers' => ['required', 'integer', Rule::in($settings['workers'])]]);
    try {
        $card->startGate($run, $in['page'], $in['workers']);
    } catch (RuntimeException $e) {
        return response()->json(['message' => $e->getMessage()], 409);
    }

    return ['ok' => true];
})->whereNumber('id');

// --- individual tests, and the first report card ---------------------------------

Route::view('/tests', 'home');

Route::get('/info', fn (LoadTest $test) => $test->info());
Route::get('/state', fn (LoadTest $test) => $test->state());
Route::get('/results', fn (LoadTest $test) => $test->results());
Route::get('/tunes', fn (LoadTest $test) => $test->tunes());
Route::get('/results/{file}', function (LoadTest $test, string $file) {
    $json = $test->result($file) ?? abort(404);

    return response($json, 200, ['Content-Type' => 'application/json']);
});

Route::post('/start', function (Request $request, LoadTest $test) {
    $info = $test->info();
    $in = $request->validate([
        'target' => ['required', 'string', Rule::in(array_keys($info['targets']))],
        'visitors' => 'required|integer|between:1,3000', // (ai) loadtest.py raises macOS's open-file limit to 4,096
        'ramp' => 'required|integer|between:0,600',
    ]);
    $crowd = ['--visitors', (string) $in['visitors'], '--ramp', (string) $in['ramp']];

    if (empty($info['targets'][$in['target']]['managed'])) {
        // (ai) loadtest.py refuses public addresses here, because --allow-host is never passed.
        $arguments = ['flood', '--target', $in['target'], ...$crowd];
    } else {
        $more = $request->validate([
            'page' => ['required', Rule::in(array_keys($info['pages']))],
            'only' => 'required|array|min:1',
            'only.*' => ['string', 'distinct', Rule::in(array_keys($info['scenarios']))],
            'rate' => 'required|integer|between:1,100000',
            'burst' => 'required|integer|between:1,10000',
            'busy_at' => 'required|integer|between:1,100000',
            'site_workers' => 'required|integer|between:1,64',
            'work_ms' => 'required|integer|between:1,10000',
        ]);
        $arguments = ['compare', ...$crowd, '--page', $more['page'], '--only', ...$more['only']];
        foreach (['rate', 'burst', 'busy_at', 'site_workers', 'work_ms'] as $key) {
            array_push($arguments, '--'.str_replace('_', '-', $key), (string) $more[$key]);
        }
    }

    try {
        $test->start($arguments);
    } catch (RuntimeException $e) {
        return response()->json(['message' => $e->getMessage()], 409);
    }

    return $test->state();
});

// (ai) The rows of the report card: a built-in delay in milliseconds, or the page that uses the processor. app.js has the same list.
$cardPages = ['0', '500', '1000', '2000', '5000', '10000', 'cpu'];

Route::post('/tune', function (Request $request, LoadTest $test) use ($cardPages) {
    $in = $request->validate([
        'visitors' => 'required|integer|between:60,3000',
        'ramp' => 'required|integer|between:1,600',
        'site_workers' => 'required|integer|between:1,64',
        'slow_after' => 'required|numeric|between:0.1,60',
        'never_after' => 'required|numeric|between:0.1,120|gte:slow_after',
        'slow_times' => 'required|numeric|between:1.1,10',
        'never_times' => 'required|numeric|between:1.1,20|gte:slow_times',
        'pages' => 'required|array|between:1,7',
        'pages.*' => ['distinct', Rule::in($cardPages)],
    ], [
        'never_after.gte' => 'Fast pages: the maximum response time cannot be lower than the 95% limit.',
        'never_times.gte' => 'Slow pages: the maximum response time cannot be lower than the 95% limit.',
    ]);
    $arguments = ['tune', '--visitors', (string) $in['visitors'], '--ramp', (string) $in['ramp'],
        '--site-workers', (string) $in['site_workers'], '--slow-after', (string) $in['slow_after'],
        '--never-after', (string) $in['never_after'], '--slow-times', (string) $in['slow_times'],
        '--never-times', (string) $in['never_times'], '--pages', ...array_map('strval', $in['pages'])];

    try {
        $test->start($arguments);
    } catch (RuntimeException $e) {
        return response()->json(['message' => $e->getMessage()], 409);
    }

    return $test->state();
});

Route::post('/stop', function (LoadTest $test) {
    try {
        $test->stop();
    } catch (RuntimeException $e) {
        return response()->json(['message' => $e->getMessage()], 409);
    }

    return $test->state();
});
