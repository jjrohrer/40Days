<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    // (ai) SQLite can't change this inside a transaction.
    public $withinTransaction = false;

    public function up(): void
    {
        // (ai) reportcard.py writes results while the page reads them. This lets both happen at once.
        if (DB::getDriverName() === 'sqlite') {
            DB::statement('PRAGMA journal_mode=WAL');
        }

        // (ai) Each site is a separate project. Results always hang under one site.
        Schema::create('sites', function (Blueprint $table) {
            $table->id();
            $table->string('name');
            $table->string('kind'); // calibration or target
            $table->string('address')->default('');
            $table->json('settings'); // goal, seconds, workers, rules, hosts
            $table->unsignedBigInteger('start_run_id')->nullable(); // whose baselines set the limits of the next run
        });
        Schema::create('pages', function (Blueprint $table) {
            $table->id();
            $table->foreignId('site_id')->constrained();
            $table->string('name');
            $table->string('path')->default('');
            $table->string('key')->nullable(); // calibration pages only: the delay in milliseconds, or cpu
            $table->string('proof')->default('');
            $table->boolean('signed')->default(false);
            $table->unsignedInteger('admits')->nullable(); // Floodgate's admit rate, as entered
            $table->boolean('removed')->default(false); // kept, because older runs still refer to it
        });
        Schema::create('runs', function (Blueprint $table) {
            $table->id();
            $table->foreignId('site_id')->constrained();
            $table->unsignedBigInteger('from_run_id')->nullable();
            $table->double('started_at');
            $table->double('finished_at')->nullable();
            $table->string('state'); // running, done, stopped or failed
            $table->text('error')->nullable();
            $table->string('comment')->default('');
            $table->json('settings'); // frozen when the run is made
        });
        Schema::create('page_results', function (Blueprint $table) {
            $table->id();
            $table->foreignId('run_id')->constrained()->cascadeOnDelete();
            $table->foreignId('page_id')->constrained();
            $table->string('status'); // tested, skipped or failed
            $table->text('note')->nullable();
            $table->double('baseline')->nullable(); // measured in this run
            $table->double('limits_from')->nullable(); // the baseline that set the limits
            $table->json('limits')->nullable();
            $table->json('cost')->nullable();
            $table->json('server')->nullable();
        });
        Schema::create('surges', function (Blueprint $table) {
            $table->id();
            $table->foreignId('run_id')->constrained()->cascadeOnDelete();
            $table->foreignId('page_id')->constrained();
            $table->unsignedInteger('workers')->nullable();
            $table->unsignedInteger('visitors');
            $table->boolean('ok');
            $table->unsignedInteger('errors');
            $table->double('p95')->nullable();
            $table->double('longest')->nullable();
            $table->unsignedInteger('waited');
            $table->double('last_in')->nullable();
            $table->json('reasons');
            $table->json('detail');
            $table->double('at');
        });
        Schema::create('gate_tests', function (Blueprint $table) {
            $table->id();
            $table->foreignId('run_id')->constrained()->cascadeOnDelete();
            $table->foreignId('page_id')->constrained();
            $table->unsignedInteger('workers');
            $table->boolean('needed');
            $table->unsignedInteger('rate')->nullable(); // null: no tested rate passed
            $table->double('seconds')->nullable();
            $table->boolean('complete'); // false: the rate held, and the finish time was calculated
            $table->json('detail');
            $table->double('at');
        });

        $site = DB::table('sites')->insertGetId(['name' => 'Calibration site', 'kind' => 'calibration',
            'settings' => json_encode(['goal' => 1000, 'seconds' => 10, 'workers' => 256, 'rules' => [1, 2, 2, 4], 'hosts' => []])]);
        // (ai) The same pages as loadtest.py's report card.
        foreach (['0' => 'No added delay', '500' => '0.5-second delay', 'cpu' => 'Processor-bound, 0.5 seconds', '1000' => '1-second delay',
            '2000' => '2-second delay', '5000' => '5-second delay', '10000' => '10-second delay'] as $key => $name) {
            DB::table('pages')->insert(['site_id' => $site, 'name' => $name, 'key' => (string) $key, 'proof' => 'DEMO-PAGE-OK']);
        }
    }

    public function down(): void
    {
        foreach (['gate_tests', 'surges', 'page_results', 'runs', 'pages', 'sites'] as $table) {
            Schema::dropIfExists($table);
        }
    }
};
