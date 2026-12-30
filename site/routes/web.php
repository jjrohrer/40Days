<?php

use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Redis;
use Illuminate\Support\Facades\Route;

// (ai) Five kinds of page, each with no queue, always behind Floodgate, and behind Floodgate only
// when busy. Only the middleware differs within a kind. loadtest.py has the same list (PAGES).
$page = fn (string $note) => response("<!doctype html><title>Demo class</title><h1>DEMO-PAGE-OK</h1><p>{$note}</p>");

// (ai) No work: shows what this machine can do with a bare Laravel page.
$nothing = fn () => $page('No pause.');

// (ai) Holds one PHP worker for DEMO_WORK_MS, so (workers / seconds per page) is the site's hard limit.
$slow = function () use ($page) {
    usleep(max(0, (int) env('DEMO_WORK_MS', 500)) * 1000);

    return $page('You are in.');
};

// (ai) 20 round trips to Redis, on keys shared by every visitor.
$redis = function () use ($page) {
    for ($i = 0; $i < 10; $i++) {
        Redis::incr("demo:{$i}");
        Redis::get("demo:{$i}");
    }

    return $page('Used Redis.');
};

// (ai) One write and one read. loadtest.py creates the table in a throwaway SQLite file.
$database = function () use ($page) {
    DB::table('visits')->insert(['at' => microtime(true)]);
    DB::table('visits')->orderByDesc('id')->limit(20)->get();

    return $page('Used a database.');
};

// (ai) The same amount of processor work every time, about half a second alone on a 12-core Mac. It never waits, so
// once every core is busy, more workers only make each page slower.
$cpu = function () use ($page) {
    hash_pbkdf2('sha256', 'demo', 'demo', 460_000);

    return $page('Used the processor.');
};

$queue = 'floodgate:'.env('DEMO_QUEUE', 'demo');
$whenBusy = $queue.','.env('DEMO_BUSY_AT', 60);

Route::get('/fast', $nothing);
Route::get('/fast/protected', $nothing)->middleware($queue);
Route::get('/fast/busy', $nothing)->middleware($whenBusy);

Route::get('/open', $slow);
Route::get('/protected', $slow)->middleware($queue);
Route::get('/busy', $slow)->middleware($whenBusy);

Route::get('/redis', $redis);
Route::get('/redis/protected', $redis)->middleware($queue);
Route::get('/redis/busy', $redis)->middleware($whenBusy);

Route::get('/database', $database);
Route::get('/database/protected', $database)->middleware($queue);
Route::get('/database/busy', $database)->middleware($whenBusy);

Route::get('/cpu', $cpu);
Route::get('/cpu/protected', $cpu)->middleware($queue);
Route::get('/cpu/busy', $cpu)->middleware($whenBusy);
