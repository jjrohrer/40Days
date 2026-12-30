<!doctype html>
<html lang="en">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="csrf-token" content="{{ csrf_token() }}">
    <title>40-Day Smite</title>
    <link rel="stylesheet" href="/app.css?v={{ filemtime(public_path('app.css')) }}">
</head>
<body>
<header>
    <h1>40-Day Smite</h1>
    <p>Load testing with Floodgate. Goal: 1,000 visitors in 10 seconds with no errors.</p>
</header>
<p id="problem" role="alert" hidden></p>
<main>
    <section class="card wide" aria-labelledby="subject-title">
        <h2 id="subject-title">Test environment: calibration site, local</h2>
        <div class="machine">
            <h3 id="machine">This Mac</h3>
            <ol class="flow">
                <li><strong>Load generator</strong><span id="flow-crowd">Simulated visitors</span></li>
                <li><strong>Floodgate</strong><span id="flow-gate">Virtual waiting room</span></li>
                <li class="subject"><strong>Calibration site</strong><span id="flow-site">Test pages with set response times</span></li>
            </ol>
            <p class="quiet">All components run on the same machine and share its processor and memory. Network latency is not included.</p>
        </div>
        <div class="pair">
            <div>
                <h3>What this validates</h3>
                <p>Floodgate's behavior under load, and how response time and worker count affect capacity.</p>
            </div>
            <div>
                <h3>Limitations</h3>
                <p>Results do not predict the target site's capacity. Its pages, database and server differ, so it must be tested separately.</p>
            </div>
        </div>
        <h3>Test stages</h3>
        <ol class="path">
            <li class="here" aria-current="step"><strong>1. Local</strong><span>Calibration site on this Mac. Current stage.</span></li>
            <li><strong>2. Dedicated server</strong><span>Calibration site on a remote server, with load generated from a separate machine.</span></li>
            <li><strong>3. Target site</strong><span>The target application on its own infrastructure.</span></li>
        </ol>
    </section>

    <section class="card wide" aria-labelledby="conditions-title">
        <h2 id="conditions-title">Report card: calibration site, local</h2>
        <form id="tune">
            <fieldset id="tune-fields">
                <div class="pair rules">
                    <section class="subcard" aria-labelledby="send-title">
                        <h3 id="send-title">Load profile</h3>
                        <ul>
                            <li><strong>Visitors:</strong> <input name="visitors" type="number" min="60" max="3000" required aria-label="Visitors"></li>
                            <li><strong>Arrival window:</strong> <input name="ramp" type="number" min="1" max="600" required aria-label="Arrival window in seconds"> seconds</li>
                        </ul>
                        <h3 class="server">Server configuration</h3>
                        <ul>
                            <li><strong>PHP workers:</strong> <input name="site_workers" type="number" min="1" max="64" required aria-label="PHP workers" aria-describedby="workers-help"></li>
                        </ul>
                        <p id="workers-help" class="quiet small">The number of requests the calibration site can process at the same time. Additional requests wait for a free worker. Every measured result below uses this number. Set it to match the server you want to model.</p>
                    </section>
                    <section class="subcard" aria-labelledby="pass-title">
                        <h3 id="pass-title">Pass criteria</h3>
                        <ul>
                            <li><strong>All pages:</strong> no errors.</li>
                            <li><strong>Fast pages:</strong> 95% of responses within
                                <input name="slow_after" type="number" min="0.1" max="60" step="0.1" required aria-label="Fast pages: seconds within which 95% of responses must arrive">
                                seconds, and all within
                                <input name="never_after" type="number" min="0.1" max="120" step="0.1" required aria-label="Fast pages: maximum response time in seconds"> seconds.</li>
                            <li><strong>Slow pages:</strong> 95% of responses within
                                <input name="slow_times" type="number" min="1.1" max="10" step="0.1" required aria-label="Slow pages: multiple of the baseline within which 95% of responses must arrive">
                                times the baseline, and all within
                                <input name="never_times" type="number" min="1.1" max="20" step="0.1" required aria-label="Slow pages: maximum response time as a multiple of the baseline"> times.</li>
                        </ul>
                    </section>
                </div>
            </fieldset>
            <p class="quiet">Response time excludes time in the queue. The baseline is a page's response time for a single visitor with no other load. The longer of the fast and slow limits applies to each page.</p>
            <h3>Results</h3>
            <p class="quiet">The same load applied to pages with different response times. <span class="sum">Gray italics are estimates</span>; all other values are measured. Expand a page for its recommended action and supporting data.</p>
            <p id="tune-note" role="status" hidden></p>
            <div id="card"></div>
            <button type="button" id="tune-start" class="primary" hidden></button>
            <p class="caution"><strong>These settings apply only to the calibration site in this environment.</strong> Test the target site separately. They also assume one request per visitor. If each arrival makes five requests, divide the admit rate by five.</p>
        </form>
    </section>

    <section class="card wide" aria-labelledby="health-title">
        <h2 id="health-title">Floodgate verification</h2>
        <div id="health"></div>
    </section>

    <details class="card wide" id="advanced">
        <summary><h2>Advanced: individual tests</h2></summary>
        <h3>New test</h3>
        <form id="form">
            <fieldset id="fields">
                <div class="fields">
                    <label>Site <select name="target"></select></label>
                    <label>Visitors <input name="visitors" type="number" min="1" max="3000" required></label>
                    <label>Arrival window (seconds) <input name="ramp" type="number" min="0" max="600" required></label>
                </div>
                <div id="managed">
                    <div class="fields">
                        <label>Page type <select name="page"></select></label>
                        <label>Admit rate (per minute) <input name="rate" type="number" min="1" max="100000" required></label>
                        <label>Burst <input name="burst" type="number" min="1" max="10000" required></label>
                        <label>Activation threshold (visitors per minute) <input name="busy_at" type="number" min="1" max="100000" required></label>
                        <label>PHP workers <input name="site_workers" type="number" min="1" max="64" required></label>
                        <label>Slow page delay (ms) <input name="work_ms" type="number" min="1" max="10000" required></label>
                    </div>
                    <div id="scenarios" class="checks" role="group" aria-label="Configurations to test"></div>
                </div>
                <p id="public" class="quiet" hidden></p>
                <button type="submit" id="start" class="primary">Start test</button>
            </fieldset>
            <details><summary>Test configuration</summary><div id="single-next"></div></details>
        </form>
        <section id="single" aria-labelledby="single-title" hidden>
            <h3 id="single-title">Most recent test</h3>
            <div class="pair">
                <section class="subcard" aria-labelledby="now-title">
                    <h3 id="now-title">Progress</h3>
                    <div id="now"></div>
                    <div id="now-stop" hidden></div>
                </section>
                <section class="subcard" aria-labelledby="settings-title">
                    <h3 id="settings-title">Configuration</h3>
                    <div id="settings"></div>
                </section>
            </div>
        </section>
        <h3>Results</h3>
        <div class="fields filters">
            <label>Test <select id="run"></select></label>
            <label>Compare with <select id="versus"></select></label>
            <label>Chart metric <select id="metric">
                <option value="in">Served</option>
                <option value="waiting">In queue</option>
                <option value="failed">Failed</option>
            </select></label>
        </div>
        <div id="results"></div>
    </details>
</main>
<div id="tip" role="status" hidden></div>
<script src="/app.js?v={{ filemtime(public_path('app.js')) }}"></script>
</body>
</html>
