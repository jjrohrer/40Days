<?php

use Illuminate\Foundation\Application;
use Illuminate\Http\Request;

define('LARAVEL_START', microtime(true));

// (ai) A fresh checkout has no storage folder, because git ignores it.
foreach (['framework/cache/data', 'framework/views', 'framework/sessions', 'logs'] as $folder) {
    is_dir(__DIR__.'/../storage/'.$folder) || mkdir(__DIR__.'/../storage/'.$folder, 0755, true);
}

require __DIR__.'/../vendor/autoload.php';

/** @var Application $app */
$app = require_once __DIR__.'/../bootstrap/app.php';

$app->handleRequest(Request::capture());
