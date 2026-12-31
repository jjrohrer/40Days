<?php

// (ai) Creates the demo account and queue, then prints the account's public key.
// loadtest.py runs this from the Floodgate folder, against its own throwaway database.

use Floodgate\Models\Account;
use Floodgate\Support\SigningKeys;
use Illuminate\Contracts\Console\Kernel;

require getcwd().'/vendor/autoload.php';

$app = require getcwd().'/bootstrap/app.php';
$app->make(Kernel::class)->bootstrap();

$database = (string) config('database.connections.sqlite.database');
if (config('database.default') !== 'sqlite' || ! str_starts_with($database, __DIR__.'/.run/')) {
    fwrite(STDERR, "Refusing to seed: this is not the demo database.\n");
    exit(1);
}

$account = Account::create(['name' => 'Demo', 'slug' => 'demo']);
$account->queues()->create([
    'key' => (string) getenv('DEMO_QUEUE'),
    'name' => 'Demo class',
    'rate' => (int) getenv('DEMO_RATE'),
    'period' => 60,
    'burst' => (int) getenv('DEMO_BURST'),
    'pass_ttl' => 3600,
    'origins' => [(string) getenv('DEMO_SITE_URL')],
]);

echo 'PUBLIC_KEY='.app(SigningKeys::class)->publicKeyFor($account).PHP_EOL;
