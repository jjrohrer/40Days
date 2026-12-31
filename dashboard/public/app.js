// (ai) The command center page. It reads what loadtest.py writes and never sends test traffic itself.
'use strict';

const $ = (id) => document.getElementById(id);
const form = $('form');
const number = (n) => Number(n).toLocaleString('en-US');
const seconds = (n) => (n === null || n === undefined ? '-' : `${Number(n).toFixed(1)} s`);

// (ai) Each setup keeps its color in every chart, whichever setups a run contains.
const COLORS = {
    'Before: no queue': '--s1',
    'Queue, join limit 60 (default)': '--s2',
    'Queue, join limit 2000, database': '--s3',
    'Queue, join limit 2000, Redis': '--s4',
    'Queue, join limit 2000, Redis + Lua': '--s5',
    'Queue only when busy, Redis + Lua': '--s6',
};
const color = (name) => `var(${COLORS[name] || '--s1'})`;
const STORES = { redis: 'Redis', lua: 'Redis + Lua', database: 'database' };
const PAGES = { slow: 'Fixed delay', nothing: 'No added delay', redis: 'Redis access', database: 'Database access', cpu: 'Processor-bound' };

/** (ai) loadtest.py saves its step names and reasons in its own words, and saved results are looked up by them. This is how the page words them. */
const LABELS = { 'Sample site': 'Calibration site', 'Before: no queue': 'No queue', "Finding the server's limit": 'Measuring capacity', 'No protection': 'Without Floodgate',
    ConnectionResetError: 'Connection reset', ConnectionRefusedError: 'Connection refused', BrokenPipeError: 'Connection closed', RemoteDisconnected: 'Connection closed', OSError: 'Connection error', TimeoutError: 'Timed out', timeout: 'Timed out' };
const wording = (text) => LABELS[text] || String(text)
    .replace('of the limit', 'of capacity')
    .replace('Confirming with everyone', 'Full-load verification').replace(', try ', ', attempt ')
    .replace(/^Queue only when busy/, 'Queue above activation threshold')
    .replace(/^gave up after (\d+)s/, 'Timed out after $1 s')
    .replace(/^(\d+) saw an error after (\d+)s, so it was stopped/, '$1 failed; stopped after $2 s')
    .replace(/^(\d+) waited more than ([\d.]+)s, which nobody should/, '$1 exceeded the $2 s maximum')
    .replace(/^(\d+) of (\d+) waited more than ([\d.]+)s for the page/, '$1 of $2 responses exceeded $3 s')
    .replace(/^(\d+) of (\d+) waited more than ([\d.]+)s for the waiting page/, '$1 of $2 waiting room responses exceeded $3 s')
    .replace(/^pages were getting slower \(([\d.]+)s, then ([\d.]+)s\)/, 'response time rose from $1 s to $2 s')
    .replace(/^let in (\d+) a minute instead of (\d+)/, 'admitted $1 per minute instead of $2')
    .replace('skipped the line', 'bypassed the queue').replace('let in out of turn', 'admitted out of order').replace('given a place out of order', 'queued out of order');
const CONDITIONS = ['site_workers', 'visitors', 'ramp', 'slow_after', 'never_after', 'slow_times', 'never_times'];
const METRICS = { in: 'Served', waiting: 'In queue', failed: 'Failed' };

let info = null;
let state = { running: false, live: null };
let runs = [];
let tunes = [];
const loaded = {};

/** (ai) Text always goes in as text, never as HTML, because names come from files. */
function h(tag, attributes = {}, ...children) {
    const svg = ['svg', 'g', 'path', 'line', 'text', 'rect', 'circle'].includes(tag);
    const node = svg ? document.createElementNS('http://www.w3.org/2000/svg', tag) : document.createElement(tag);
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
    node.append(...children.flat().filter((c) => c !== null && c !== undefined));
    return node;
}

function problem(message) {
    $('problem').textContent = message || '';
    $('problem').hidden = !message;
}

async function api(path, body) {
    const response = await fetch(path, body === undefined ? { headers: { Accept: 'application/json' } } : {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-CSRF-TOKEN': document.querySelector('meta[name=csrf-token]').content },
        body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(response.status === 419 ? 'Your session has expired. Reload the page and try again.' : data.message || `The request failed (error ${response.status}).`);
    return data;
}

// --- settings ---------------------------------------------------------------

function chosen() {
    // (ai) Not FormData: it leaves out disabled fields, and these are disabled while a test runs.
    const data = Object.fromEntries([...form.elements].filter((field) => field.name && field.type !== 'checkbox').map((field) => [field.name, field.value]));
    for (const key of ['visitors', 'ramp', 'rate', 'burst', 'busy_at', 'site_workers', 'work_ms']) data[key] = Number(data[key]);
    data.only = [...form.querySelectorAll('[name=only]:checked')].map((box) => box.value);
    return data;
}

/** The same shape loadtest.py saves with a run, for the test that would start now. */
function aboutNext() {
    const c = chosen();
    const target = info.targets[c.target] || {};
    if (!target.managed) {
        return { target: target.name || c.target, where: target.where, gate_url: target.gate_url, expect: target.expect,
            pages: [{ scenario: target.name || c.target, url: target.url }], visitors: c.visitors, ramp: c.ramp, queue: target.queue, floodgate: target.floodgate };
    }
    return {
        target: target.name, where: target.where, gate_url: info.gate_url, expect: info.expect,
        pages: c.only.map((key) => {
            const s = info.scenarios[key];
            return { scenario: s.name, url: info.site_url + info.pages[c.page][s.protection], stored_in: s.stored_in, join_limit: s.join_limit, protection: s.protection };
        }),
        page: c.page, visitors: c.visitors, ramp: c.ramp, queue: { rate: c.rate, burst: c.burst, busy_at: c.busy_at },
        site_workers: c.site_workers, work_ms: c.page === 'slow' ? c.work_ms : null, floodgate: info.floodgate,
    };
}

function tuneInputs() {
    // (ai) Not FormData: it leaves out disabled fields, and these are disabled while a test runs.
    return Object.fromEntries(CONDITIONS.map((key) => [key, Number($('tune')[key].value)]));
}

const exact = (n) => (n < 1 ? `${Math.round(n * 1000)} ms` : `${n.toFixed(2)} s`);
const span = (s) => (s < 60 ? `${Math.round(s)} s` : `${number(Math.floor(Math.round(s) / 60))} min ${Math.round(s) % 60} s`);
const say = (n) => number(n >= 10 ? Math.round(n) : Math.round(n * 10) / 10);

// (ai) The rows of the report card, by built-in delay in milliseconds. dashboard/routes/web.php allows the same list.
const SPEEDS = { 0: 'No added delay', 500: '0.5-second delay', 1000: '1-second delay', 2000: '2-second delay', 5000: '5-second delay', 10000: '10-second delay',
    cpu: 'Processor-bound, 0.5 seconds' };
const ROWS = Object.keys(SPEEDS).map((key) => (key === 'cpu' ? key : Number(key)));
// (ai) The rows that are open. Only a click changes this, never a test, and this tab remembers it when the page is reloaded.
const opened = new Set(JSON.parse(sessionStorage.getItem('opened') || '[]').filter((ms) => ROWS.includes(ms)));
const answers = Object.fromEntries(ROWS.map((ms) => [ms, h('div', { class: 'answer' })])); // (ai) each row keeps its own box, so redrawing the table doesn't reset it
// (ai) The line under the row being measured. It stays one element, so its button can be clicked while the text changes every second.
const liveText = h('span', {});
const liveLine = h('div', { class: 'live' }, h('span', { class: 'dot', 'aria-hidden': 'true' }), liveText, stopButton());

/** The latest tuning run for this page speed under the conditions in the form, or with another number of workers. */
function measured(ms, workers = tuneInputs().site_workers) {
    const c = { ...tuneInputs(), site_workers: workers };
    return tunes.find((t) => t.tune && t.page === ms && CONDITIONS.every((key) => t[key] === c[key]));
}

/** Pages a second this many workers were measured to deliver, from the quick worker check. */
const measuredLimit = (ms, workers) => ((info.worker_limits || {})[ms] || {})[workers]?.limit;

/**
 * (ai) Plain sums. The limit is workers / page time, unless it was measured; work for the processor also stops at the number of cores.
 * Floodgate then runs at two thirds of it: the tuner takes 90% of the fastest speed that held, and 75% of the limit is the one likely to.
 */
function calculated(ms, workers = tuneInputs().site_workers) {
    const c = { ...tuneInputs(), site_workers: workers };
    const one = (info.one_visitor || {})[ms];
    const raw = Object.values(info.one_visitor || {})[0]?.raw.whole ?? 0.01;
    const delay = ms === 'cpu' ? 0.5 : ms / 1000;
    const pageTime = one ? one.warm.whole : delay + raw;
    const can = measuredLimit(ms, workers) || (ms === 'cpu' ? Math.min(workers, info.cores) : workers) / pageTime;
    const surge = c.visitors / c.ramp;
    const safe = can * 0.67;
    const copes = can >= surge;
    // (ai) How long tune_page() in loadtest.py will take: it stops at the first speed that fails, probably the third,
    // and ends the full-size check early once the line has moved for long enough.
    const start = 25 + 7 * delay + Math.max(12, 6 * delay) + c.ramp + (copes ? 0 : Math.max(15, 3 * delay));
    const trials = [0.5, 0.75, 1].reduce((total, p) => total + Math.min(c.visitors, Math.max(60, can * p * Math.max(45, 12 * delay))) / (can * p) + 10, 0);
    const confirm = Math.min(c.visitors / safe, Math.max(180, 20 * delay)) + 10;
    return { can, surge, copes, pageTime, tooSlow: Math.max(c.slow_after, c.slow_times * pageTime), never: Math.max(c.never_after, c.never_times * pageTime), clears: c.visitors / safe, rate: safe * 60 >= 100 ? Math.floor(safe * 6) * 10 : Math.max(1, Math.floor(safe * 60)),
        workers: Math.max(1, Math.ceil(surge * pageTime)), minutes: Math.ceil((start + (copes ? 0 : trials + confirm)) / 60) };
}

const sum = (text) => h('span', { class: 'sum' }, text);

/** The measured or calculated cells of one row: what this page does with this many workers, and a button to measure it. */
function outcome(ms, workers) {
    const s = calculated(ms, workers);
    const match = measured(ms, workers);
    const f = match && match.tune;
    const best = f && f.recommended;
    const plan = state.running && state.live && state.live.plan;
    const now = plan && plan.pages[plan.at] === ms && state.live.about.site_workers === workers;
    const go = h('button', { type: 'button' }, now ? 'Measuring…' : `${f ? 'Measure again' : 'Measure'} (${s.minutes} min)`);
    go.disabled = state.running;
    go.addEventListener('click', () => {
        $('tune').site_workers.value = workers;
        tune([ms]);
    });

    const slow = (r) => (r.slow ? h('div', { class: 'quiet small' }, `${number(r.slow.page)} over the 95% limit${r.slow.stuck ? `, ${number(r.slow.stuck)} over the maximum` : ''}`) : null);
    let withGate = sum(s.copes ? 'Not required' : `All served in ${span(s.clears)}`);
    let advice = sum(s.copes ? 'No queue required' : `${number(s.rate)} per minute`);
    if (f && f.needs_queue === false) [withGate, advice] = ['Not required', 'No queue required'];
    else if (f && best) {
        withGate = best.unfinished
            ? [`✓ No errors. ${number(best.got_in)} served in ${span(best.last_in)}. `, sum(`All served in ${span(best.clears)}`), slow(best)]
            : [`✓ ${number(best.got_in)} of ${number(best.visitors)} served in ${span(best.last_in)}`, slow(best)];
        advice = `${number(best.rate)} per minute`;
    } else if (f) [withGate, advice] = ['✕ No admit rate passed', 'Reduce response time or add workers'];

    return { s, f, match, go, now, cells: [
        f && f.limit ? `${say(f.limit)} per second` : measuredLimit(ms, workers) ? `${say(s.can)} per second` : sum(`${say(s.can)} per second`),
        f && f.unprotected ? [`${f.needs_queue === false ? '✓' : '✕'} ${number(f.unprotected.got_in)} of ${number(f.unprotected.visitors)} served`, slow(f.unprotected)]
            : sum(s.copes ? 'Expected to pass' : `Expected to fail: load is ${say(s.surge / s.can)}× capacity`),
        withGate, h('strong', {}, advice)] };
}

function cardTable(heads, rows) {
    return h('div', { class: 'scroll' }, h('table', {},
        h('thead', {}, h('tr', {}, heads.map((t) => h('th', { scope: 'col' }, t)))),
        // (ai) Each row and what is open under it are one group, so they can be framed together.
        rows.map(([evidence, cells, now]) => h('tbody', { class: `${evidence ? 'open' : ''} ${now ? 'now' : ''}` },
            h('tr', {}, cells.map((cell) => h('td', {}, cell))),
            now ? h('tr', {}, h('td', { colspan: heads.length }, liveLine)) : null,
            evidence ? h('tr', {}, h('td', { colspan: heads.length }, evidence)) : null))));
}

async function toggle(ms) {
    if (!opened.delete(ms)) opened.add(ms);
    sessionStorage.setItem('opened', JSON.stringify([...opened]));
    await showCard().catch((e) => problem(e.message));
    document.querySelector(`[data-row="${ms}"]`)?.focus({ preventScroll: true }); // (ai) the table was redrawn
}

/** At the end of the evidence, which can be long. Goes back to the row it belongs to. */
function closeButton(ms) {
    const button = h('button', { type: 'button', class: 'close' }, `Collapse: ${SPEEDS[ms]}`);
    button.addEventListener('click', async () => {
        await toggle(ms);
        document.querySelector(`[data-row="${ms}"]`)?.scrollIntoView({ block: 'center' });
    });
    return button;
}

/** Opens or closes the evidence under a row. */
function rowButton(ms) {
    const open = opened.has(ms);
    const button = h('button', { type: 'button', class: 'link', 'aria-expanded': String(open), 'data-row': ms }, h('span', { 'aria-hidden': 'true' }, open ? '▾ ' : '▸ '), SPEEDS[ms]);
    button.addEventListener('click', () => toggle(ms));
    return button;
}

/** A small "?" that explains something on hover, focus or tap. */
function hint(about, text) {
    const button = h('button', { type: 'button', class: 'hint', 'aria-label': `${about}: ${text}` }, '?');
    const show = () => { const b = button.getBoundingClientRect(); showTip(b.left, b.bottom - 8, [], text); };
    for (const on of ['pointerenter', 'focus', 'click']) button.addEventListener(on, show);
    for (const off of ['pointerleave', 'blur']) button.addEventListener(off, hideTip);
    return button;
}

function drawCard() {
    const c = tuneInputs();
    if (CONDITIONS.some((key) => !c[key])) return;
    $('machine').textContent = `This Mac: ${info.cores} cores, ${info.memory_gb} GB of memory`;
    $('flow-crowd').textContent = `${number(c.visitors)} simulated visitors in ${number(c.ramp)} seconds`;
    $('flow-gate').textContent = `Virtual waiting room${info.floodgate ? `, ${info.floodgate}` : ''}`;
    $('flow-site').textContent = `Test pages with set response times, ${number(c.site_workers)} worker${c.site_workers === 1 ? '' : 's'}`;
    const arriving = `${say(c.visitors / c.ramp)} visitors per second`;
    const needed = (ms, s) => {
        // (ai) Two things run out: cores, once enough pages are computing at the same time, and memory, of which workers may have half.
        // The page reports what it costs (site/LoadReport.php). Until it has, assume it only computes or only waits.
        const cost = costOf((measured(ms, c.site_workers) || {}).one_visitor) || costOf((info.one_visitor || {})[ms]);
        const byCores = cost ? Math.max(info.cores, Math.floor(info.cores * cost.total / cost.computing)) : ms === 'cpu' || ms === 0 ? info.cores : Infinity;
        const workerMb = Math.ceil(cost ? cost.memory_mb : info.worker_mb);
        const byMemory = Math.floor(info.memory_gb * 1024 / 2 / workerMb / 10) * 10;
        const computes = byCores <= byMemory;
        const room = Math.min(byCores, byMemory);
        const uses = cost ? `uses the processor for ${share(cost)} of its response time` : computes ? 'uses the processor continuously' : 'is mostly idle while it waits';
        const fits = s.workers <= room;
        const realistic = h('div', { class: 'quiet small' }, `${fits ? '✓ Within' : '✕ Exceeds'} this machine's limit of ${computes ? '' : 'about '}${number(room)}`);
        const workers = sum(`${number(s.workers)} worker${s.workers === 1 ? '' : 's'}`);
        if (!computes) {
            return [workers, hint('Worker limit', `This page ${uses}, so memory limits the number of workers, not the ${info.cores} processor cores. `
                + `Each calibration site worker uses about ${workerMb} MB, so half of this machine's ${info.memory_gb} GB supports about ${number(room)}. Workers for a full application typically use more memory, which lowers this limit.`), realistic];
        }
        if (fits) return [workers, realistic];
        return [workers, hint('Worker limit',
            `This page ${uses}. With ${info.cores} cores, more than ${number(room)} workers add no capacity, because each core can process only one request at a time. `
            + `Serving ${arriving} requires about ${number(Math.ceil(s.surge * (cost ? cost.computing / 1000 : s.pageTime)))} cores. Use a larger server or reduce the processing per page.`), realistic];
    };
    const missing = [];
    const rows = ROWS.map((ms) => {
        const { s, f, match, go, now, cells } = outcome(ms, c.site_workers);
        if (!f) missing.push(ms);
        const one = (match && match.one_visitor) || (info.one_visitor || {})[ms];
        return [opened.has(ms) && [answers[ms], closeButton(ms)], [
            [rowButton(ms), h('div', { class: 'quiet small' }, `Baseline: ${one ? exact(one.warm.whole) : 'not measured'}. Limits: 95% within ${say(s.tooSlow)} s, maximum ${say(s.never)} s`)],
            ...cells, needed(ms, s), go], now];
    });
    const without = ['Workers needed to avoid Floodgate', hint('Workers needed to avoid Floodgate',
        `An estimate, not a test result. The minimum number of workers that can serve this load without a queue: visitors per second × response time in seconds. At ${arriving}, a page with a 1-second response time requires ${number(Math.ceil(c.visitors / c.ramp))} workers. The measured results in this table use ${number(c.site_workers)}.`)];
    $('card').replaceChildren(cardTable(['Page', 'Capacity', 'Without Floodgate', 'With Floodgate', 'Recommended admit rate', without, 'Test'], rows));

    const total = missing.reduce((n, ms) => n + calculated(ms).minutes, 0);
    $('tune-start').hidden = !missing.length;
    $('tune-start').textContent = `Measure ${missing.length === 1 ? '1 remaining page' : `${missing.length} remaining pages`} (about ${number(total)} minutes)`;
    $('tune-start').disabled = state.running;
    $('tune-start').dataset.pages = missing.join(' ');
    drawHealth();
}

/** (ai) A run that failed and was cut short is mostly the opening burst, which goes in at once, so its speed says nothing about Floodgate. */
const cutShort = (t) => Boolean(t.unfinished) && !t.ok;

/** Is Floodgate itself working? Every trial of every row on the card counts. */
function drawHealth() {
    const trials = ROWS.flatMap((ms) => (measured(ms)?.tune.trials) || []).filter((t) => t.line && t.line.waited);
    if (!trials.length) return $('health').replaceChildren(h('p', { class: 'quiet' }, 'Not yet verified with these settings. Verification runs with each measurement that uses a queue.'));
    const people = trials.reduce((n, t) => n + t.line.waited, 0);
    const count = (key) => trials.reduce((n, t) => n + t.line[key], 0);
    const check = (name, bad, text) => [name, bad ? `✕ Failed: ${number(bad)} visitor${bad === 1 ? '' : 's'} affected` : '✓ Passed', text];
    const speeds = trials.filter((t) => t.line.let_in_per_minute && !cutShort(t));
    const off = Math.max(0, ...speeds.map((t) => Math.abs(t.line.let_in_per_minute / t.rate - 1)));
    $('health').replaceChildren(h('p', { class: 'quiet' }, `Based on ${number(people)} queued visitors across ${trials.length} test runs.`), table(['Check', 'Result', 'Description'], [
        check('Queue order', count('out_of_order'), 'Visitors are queued in the order they join.'),
        check('Admission order', count('out_of_turn'), 'Visitors are admitted in queue order.'),
        check('Queue enforcement', count('skipped'), 'No visitor reaches the page without passing through Floodgate.'),
        speeds.length ? ['Admit rate accuracy', `${off > 0.15 ? '✕ Failed' : '✓ Passed'}: within ${Math.max(1, Math.ceil(off * 100))}%`, 'Visitors are admitted at the configured rate. Runs that failed and stopped early are excluded.']
            : ['Admit rate accuracy', 'Not yet verified', 'All runs so far stopped early.'],
    ]));
}

/** What the page reported about itself for one visitor, or null. Starting PHP and Laravel is nearly all computing, so it counts as that. */
function costOf(one) {
    const cost = one && one.warm.cost;
    if (!cost) return null;
    const computing = Math.min(cost.total, Math.max(0.1, cost.boot + cost.cpu));
    return { ...cost, computing, other: Math.max(0, cost.total - computing - cost.db - cost.redis) };
}
const share = (cost) => (cost.computing / cost.total < 0.01 ? 'less than 1%' : `${Math.round(100 * cost.computing / cost.total)}%`);

/** Where one request's time goes. */
function requestCost(one) {
    const cost = costOf(one);
    if (!cost) return [];
    const ms = (value) => (value < 10 ? `${value.toFixed(1)} ms` : `${number(Math.round(value))} ms`);
    const tile = (value, label) => h('div', {}, h('strong', {}, value), label);
    return [h('h3', {}, 'Request cost'),
        h('div', { class: 'tiles wide-tiles' }, tile(ms(cost.computing), `Processor, ${share(cost)} of the request`), tile(ms(cost.db), 'Database'), tile(ms(cost.redis), 'Redis'),
            tile(ms(cost.other), 'Other waiting'), tile(`${number(Math.ceil(cost.memory_mb))} MB`, 'Memory per worker')),
        h('p', { class: 'quiet' }, 'Reported by the site for a single visitor. Other waiting includes configured delays and calls to external services.')];
}

/** The page on its own: what it costs before any crowd arrives. */
function oneVisitor(one, latest) {
    const tile = (value, label) => h('div', {}, h('strong', {}, exact(value)), label);
    return [h('h3', {}, 'Baseline: single visitor, no other load'),
        ...(one ? [h('div', { class: 'tiles wide-tiles' }, tile(one.cold.first, 'Cold start, time to first byte'), tile(one.warm.first, 'Warm, time to first byte'),
            tile(one.warm.whole, 'Warm, full response'), tile(one.delay, 'Configured delay'), tile(one.raw.whole, 'Page with no delay, warm')),
        h('p', { class: 'quiet' }, `Measured ${when(one.at)}. Server response only; browser rendering time is not included.`), ...requestCost(costOf(one) ? one : latest)]
            : [h('p', { class: 'quiet' }, 'Not yet measured. The baseline is recorded at the start of each measurement.')])];
}

function settingsList(about) {
    const list = h('dl');
    const row = (label, ...value) => list.append(h('dt', {}, label), h('dd', {}, ...value));
    row('Site', `${wording(about.target || 'Unknown')}${about.where ? ` (${about.where})` : ''}`);
    if ((about.pages || []).length) row(about.pages.length > 1 ? 'Page URLs' : 'Page URL', ...(about.pages || []).map((p) => h('div', {}, h('code', {}, p.url || ''),
        (about.pages.length > 1 ? ` ${wording(p.scenario)}` : ''))));
    row('Floodgate URL', about.gate_url ? h('code', {}, about.gate_url) : 'Unknown');
    if (about.expect) row('Expected content', h('code', {}, about.expect));
    if (about.visitors) row('Visitors', about.visitors === 1 ? '1, no other load' : `${number(about.visitors)} over ${about.ramp} seconds`);
    const noQueue = (about.pages || []).length > 0 && about.pages.every((p) => p.protection === 'open');
    const queue = about.queue;
    if (noQueue) row('Queue', 'None');
    else if (queue && queue.tuning && !queue.rate) row('Queue', `Admit rate varies by step, burst ${number(queue.burst)}`);
    else row('Queue', queue && queue.rate ? `Admit rate ${number(queue.rate)} per minute${queue.burst ? `, burst ${number(queue.burst)}` : ''}` : 'Unknown');
    if (queue && queue.busy_at && (about.pages || []).some((p) => p.protection === 'busy')) row('Activation threshold', `${number(queue.busy_at)} visitors per minute`);
    const queued = (about.pages || []).filter((p) => p.stored_in && p.protection !== 'open');
    if (queued.length) {
        row('Join limit', [...new Set(queued.map((p) => number(p.join_limit)))].join(' or ') + ' per minute per IP address');
        row('Queue storage', [...new Set(queued.map((p) => STORES[p.stored_in] || p.stored_in))].join(', '));
    }
    if (about.page) row('Page type', PAGES[about.page] || about.page, about.work_ms ? `, ${number(about.work_ms)} ms each` : '');
    const one = about.one_visitor;
    if (one) row('Baseline', `${exact(one.warm.whole)} warm, ${exact(one.cold.whole)} cold start${one.delay ? `, including a configured delay of ${exact(one.delay)}` : ''}`);
    else if (about.page) row('Baseline', 'Not measured');
    if (about.site_workers) row('PHP workers', number(about.site_workers));
    row('Floodgate version', about.floodgate || 'Unknown');
    return list;
}

function drawSettings() {
    // (ai) This card is about one test only: the running one, or the last one. Plans for the next sit with each form.
    const live = state.live;
    $('single-title').textContent = state.running ? 'Test in progress' : 'Most recent test';
    $('settings').replaceChildren(live && live.about ? settingsList(live.about) : h('p', { class: 'quiet' }, 'No tests have been run.'));
    if (!info) return;
    $('single-next').replaceChildren(settingsList(aboutNext()));
}

function drawForm() {
    const target = info.targets[form.target.value] || {};
    const isPublic = target.where === 'public address';
    $('managed').hidden = !target.managed;
    for (const input of $('managed').querySelectorAll('input, select')) input.disabled = !target.managed;
    $('fields').disabled = state.running;
    $('tune-fields').disabled = state.running;
    $('start').disabled = isPublic || Boolean(target.error);
    $('public').hidden = !isPublic && !target.error;
    if (target.error) $('public').textContent = `The configuration file for this site is invalid: ${target.error}`;
    else if (isPublic) {
        const hosts = [new URL(target.url).hostname, ...(target.hosts || [])].map((host) => `--allow-host ${host}`).join(' ');
        $('public').replaceChildren('Public addresses can be tested only from the command line, and only with the site owner\'s authorization: ',
            h('code', {}, `python3 loadtest.py flood --target ${form.target.value} ${hosts}`));
    }
}

function useTargetDefaults() {
    const target = info.targets[form.target.value] || {};
    form.visitors.value = target.visitors || info.defaults.visitors;
    form.ramp.value = target.ramp ?? info.defaults.ramp;
}

function fillForm() {
    form.target.replaceChildren(...Object.entries(info.targets).map(([key, t]) => h('option', { value: key }, wording(t.name || key))));
    form.page.replaceChildren(...Object.keys(info.pages).map((key) => h('option', { value: key }, PAGES[key] || key)));
    for (const key of ['page', 'rate', 'burst', 'busy_at', 'site_workers', 'work_ms']) form[key].value = info.defaults[key];
    $('scenarios').replaceChildren(...Object.entries(info.scenarios).map(([key, s]) => {
        const box = h('input', { type: 'checkbox', name: 'only', value: key });
        box.checked = ['before', 'lua', 'busy'].includes(key);
        return h('label', {}, box, ` ${wording(s.name)}`);
    }));
    useTargetDefaults();
    for (const key of CONDITIONS) $('tune')[key].value = info.tune[key];
}

// --- the answer ---------------------------------------------------------------

const both = (r, part) => (r.person && r.person[part].typical !== null ? `${seconds(r.person[part].typical)} / ${seconds(r.person[part].longest)}` : 'Not recorded');
const TIMES = ['Queue time (median / max)', 'Response time (median / max)', 'Total time (median / max)', 'Completed in'];

/** What each time column measures, exactly. */
const timesExplained = () => h('dl', { class: 'explained' },
    h('dt', {}, 'Queue time'), h('dd', {}, 'Per visitor: from arrival to admission by Floodgate.'),
    h('dt', {}, 'Response time'), h('dd', {}, 'Per visitor: from admission to receipt of the full page. Without a queue, measured from arrival.'),
    h('dt', {}, 'Total time'), h('dd', {}, 'Per visitor: queue time plus response time.'),
    h('dt', {}, 'Completed in'), h('dd', {}, 'All visitors: from the first arrival to the last completed response. Arrivals are spread over several seconds, so this can exceed the longest total time.'),
    h('dt', {}, 'Scope'), h('dd', {}, 'Times include served visitors only. Preliminary runs use fewer visitors, which shortens their queue times. Compare runs by response time.'));

/** Soft failures: blank for too long, before the page or before the waiting page. */
const tooSlow = (r) => (r.slow ? `${number(r.slow.page)} of ${number(r.slow.page_of)}${r.slow.line ? `, plus ${number(r.slow.line)} of ${number(r.slow.line_of)} waiting room responses` : ''}${r.slow.stuck ? `. ${number(r.slow.stuck)} over the ${say(r.slow.never)} s maximum` : ''}` : 'Not recorded');

function trialRows(found) {
    const rows = [];
    if (found.unprotected) {
        const u = found.unprotected;
        rows.push([wording('No protection'), '-', found.needs_queue === false ? '✓ Passed' : '✕ Failed', `${number(u.got_in)} of ${number(u.visitors)}`, tooSlow(u), '-', both(u, 'page'), both(u, 'whole'), seconds(u.last_in), '-']);
    }
    for (const t of found.trials) {
        const problems = t.floodgate_problems.filter((text) => !(cutShort(t) && text.startsWith('let in ')));
        rows.push([wording(t.name), number(t.rate), t.ok ? '✓ Passed' : `✕ Failed: ${t.reasons.map(wording).join('; ')}`,`${number(t.got_in)} of ${number(t.visitors)}${t.unfinished ? ', stopped early' : ''}`, tooSlow(t), both(t, 'line'), both(t, 'page'), both(t, 'whole'), t.unfinished ? 'Not completed' : seconds(t.last_in),
            problems.length ? `✕ ${problems.map(wording).join('; ')}` : cutShort(t) ? '✓ Passed. Admit rate not evaluated' : '✓ Passed']);
    }
    return rows;
}

/** What to do about this page, first thing in an open row. The names are Floodgate's own: Admit rate and Burst in its portal, the rest in its .env file. */
function recommendedAction(found, running, about) {
    const box = (title, ...rest) => h('section', { class: 'action' }, h('h3', {}, 'Recommended action'), h('div', { class: 'hero' }, title), ...rest);
    const text = (...words) => h('p', {}, ...words);
    if (running) return box('Measurement in progress', text('Recommended settings will appear here when the measurement is complete.'));
    if (!found) return box('Measure this page', text('Current values are estimates. Run a measurement to get recommended settings.'));
    const workers = `${number(about.site_workers)} worker${about.site_workers === 1 ? '' : 's'}`;
    if (found.needs_queue === false) return box('No queue required', text(`This page passed without Floodgate using ${workers}. No Floodgate configuration is required for this load.`));
    const best = found.recommended;
    if (!best) return box('Reduce response time or add workers', text(`No tested admit rate met the pass criteria with ${workers}. Make the change, then measure again.`));

    const setting = (name, value, why) => [h('dt', {}, name), h('dd', {}, h('strong', {}, value), h('div', { class: 'quiet small' }, why))];
    const joins = (about.pages || [])[0]?.join_limit;
    return box(`Set the admit rate to ${number(best.rate)} per minute`,
        h('p', { class: 'quiet' }, 'These values apply to the calibration site in this environment. For the target site, follow the same steps with values from its own test.'),
        h('div', { class: 'pair' },
            h('div', {}, h('h4', {}, '1. Configure the queue in the Floodgate portal'), h('dl', {},
                setting('Admit rate', `${number(best.rate)} per minute`, `Assumes one request per visitor. For five requests per visitor, use ${number(Math.max(1, Math.floor(best.rate / 5)))}.`),
                about.queue?.burst ? setting('Burst', number(about.queue.burst), 'Maximum visitors admitted at the same time.') : [])),
            h('div', {}, h('h4', {}, '2. Set these values in the Floodgate server\'s .env file'),
                h('pre', {}, `FLOODGATE_CACHE=redis\nFLOODGATE_LUA=true${joins ? `\nFLOODGATE_JOIN_MAX=${joins}` : ''}`),
                h('p', { class: 'quiet small' }, 'The first two settings store the queue in Redis and update it with Lua scripts, as tested here. FLOODGATE_JOIN_MAX limits how many visitors can join per minute from one IP address. The default is 60, which is too low when many visitors share an address, as in a school.'))),
        h('h4', {}, '3. Protect the entry page'), text('Apply Floodgate to the page where visitors arrive, not to every page. Admitted visitors receive a pass that covers the other pages behind the same queue.'));
}

/** The evidence for one open row. */
function drawAnswer(ms) {
    const plan = state.running && state.live && state.live.plan;
    const running = Boolean(plan) && plan.pages[plan.at] === ms;
    const box = answers[ms];
    if (running && box.querySelector('svg:hover')) hideTip(); // (ai) this row is redrawn every second, which would leave a tooltip behind
    const match = measured(ms);
    const data = running || !match ? null : loaded[match.file];
    const found = running ? state.live.tune : data && data.tune;
    const parts = [recommendedAction(found, running, data && data.about)];
    parts.push(...oneVisitor((running ? state.live.about.one_visitor : match && match.one_visitor) || (info.one_visitor || {})[ms], (info.one_visitor || {})[ms]));
    if (!found) {
        parts.push(h('h3', {}, 'Results under load'), h('p', { class: 'quiet' }, running ? 'Measuring capacity…' : 'Not measured with these settings. The values shown for this page are estimates.'));
        return box.replaceChildren(...parts);
    }

    const best = found.recommended;
    parts.push(h('h3', {}, 'Results under load'));
    if (!running && found.needs_queue === false) {
        parts.push(h('p', {}, `All ${number(found.unprotected.visitors)} visitors were served without a queue or errors. Median response time: ${exact(found.unprotected.page_p50)}.`));
    } else if (running) parts.push(h('p', {}, `Current step: ${wording(state.live.current || 'Starting')}. Results are added as each step completes.`), ...crowdNow(state.live));
    else if (best) {
        const spare = best.rate < found.fastest ? ` The highest admit rate that passed was ${number(found.fastest)} per minute; the recommendation includes a safety margin.` : '';
        const u = found.unprotected;
        parts.push(h('p', {}, (best.unfinished
                ? `Verified under full load with ${number(best.visitors)} visitors and no errors. The run ended as planned after ${span(best.last_in)}, with ${number(best.got_in)} served. Estimated time to serve all visitors: ${span(best.clears)}. `
                : `Verified under full load: ${number(best.got_in)} of ${number(best.visitors)} visitors served in ${span(best.last_in)} with no errors. `)
                + (best.person && !best.unfinished ? `Median queue time was ${number(Math.round(best.person.line.typical))} seconds and median response time was ${best.person.page.typical.toFixed(1)} seconds. ` : '')
                + `Without Floodgate, ${number(u.got_in)} visitors were served.${spare}`));
    } else parts.push(h('p', {}, 'No admit rate passed both the preliminary and full-load runs.'));
    if (found.limit) parts.push(h('p', {}, `Measured capacity: ${found.limit.toFixed(1)} pages per second.`));

    if (data) {
        const series = [['No protection', '--s1'], [best && best.name, '--s2']].filter(([name]) => name && data.results[name])
            .map(([name, c]) => ({ name: name === best?.name ? `Floodgate at ${number(best.rate)} per minute` : wording(name), color: `var(${c})`, points: data.results[name].timeline.map((p) => [p.t, p.in]) }));
        parts.push(h('h3', {}, 'Visitors served over time'), lineChart(series, { total: data.settings.visitors, label: 'Visitors served over time, with and without Floodgate' }));
    }
    const rows = trialRows(found);
    if (rows.length) {
        const evidence = table(['Test run', 'Admit rate (per minute)', 'Result', 'Served', 'Over 95% limit', ...TIMES, 'Floodgate checks'], rows);
        if (best) evidence.querySelectorAll('tbody tr')[rows.findIndex((r) => r[0] === wording(best.name))]?.classList.add('recommended');
        parts.push(h('h3', {}, 'Test runs'), h('p', { class: 'quiet' }, 'Admit rates are tested with a smaller load first, then the recommended rate is verified under full load. A run fails if any request fails, a response time limit is exceeded, or response times keep rising. After a failure, higher rates are skipped. Full-load verification ends after about 3 minutes if there are no failures.'), evidence, timesExplained());
    }
    const conditions = h('details', {}, h('summary', {}, 'Test configuration'),settingsList(running ? state.live.about : data.about));
    conditions.open = Boolean(box.querySelector('details')?.open); // (ai) a running row is redrawn every second
    parts.push(conditions);
    box.replaceChildren(...parts);
}

async function loadTunes() {
    tunes = await api('/tunes');
    await showCard();
}

/** Redraw the card, with the evidence of every open row. */
async function showCard() {
    for (const ms of opened) {
        const match = measured(ms);
        if (match) loaded[match.file] ||= await api(`/results/${match.file}`);
    }
    drawCard();
    opened.forEach(drawAnswer);
}

async function tune(pages) {
    problem('');
    if (!$('tune').reportValidity()) return;
    try {
        await api('/tune', { ...tuneInputs(), pages });
    } catch (error) {
        problem(error.message);
    }
    await poll();
}

// --- now --------------------------------------------------------------------

/** Stops whatever is running. Each button is made once, so redrawing the progress never swallows a click. */
function stopButton() {
    const stop = h('button', { type: 'button', class: 'stop' }, 'Stop test');
    stop.addEventListener('click', async () => {
        stop.disabled = true;
        stop.textContent = 'Stopping…';
        stop.dataset.run = state.live?.started;
        await api('/stop', {}).catch((e) => {
            problem(e.message);
            stop.dataset.run = '';
        });
    });
    return stop;
}

/** (ai) A stop button is ready again once the run it stopped is over. */
function readyStop(stop) {
    if (state.running && stop.dataset.run === String(state.live?.started)) return;
    stop.disabled = false;
    stop.textContent = 'Stop test';
}

const latest = (live) => ((live.timelines || {})[live.current] || []).slice(-1)[0];
const steps = (live) => {
    const names = live.scenarios || [];
    return names.length > 1 && names.includes(live.current) ? `Step ${names.indexOf(live.current) + 1} of ${names.length}: ` : '';
};

/** Where the crowd is right now, in the current step. */
function crowdNow(live) {
    const timeline = (live.timelines || {})[live.current] || [];
    const last = latest(live);
    if (!last) return [];
    const tile = (label, value) => h('div', {}, h('strong', {}, number(value)), label);
    return [h('div', { class: 'tiles' }, tile('Served', last.in), tile('In queue', last.waiting), tile('Loading', last.loading), tile('Failed', last.failed), tile('Not yet arrived', last.coming)),
        lineChart([
            { name: 'Served', color: 'var(--s1)', points: timeline.map((p) => [p.t, p.in]) },
            { name: 'In queue', color: 'var(--s4)', points: timeline.map((p) => [p.t, p.waiting]) },
            { name: 'Failed', color: 'var(--bad)', points: timeline.map((p) => [p.t, p.failed]) },
        ], { total: timeline[0].coming + timeline[0].loading + timeline[0].waiting + timeline[0].in + timeline[0].failed, label: 'Visitors over time in the current step' })];
}

/** Report card runs show their progress in the row being measured. Anything else belongs to Advanced. */
function drawNow() {
    const live = state.live;
    const box = $('now');
    const single = Boolean(live) && live.command !== 'tune';
    $('single').hidden = !single;
    readyStop(liveLine.querySelector('.stop'));
    readyStop($('now-stop').firstChild);
    $('now-stop').hidden = !state.running;

    const last = live && latest(live);
    if (state.running && live && !single) {
        liveText.textContent = `${steps(live)}${wording(live.current || 'Starting')}${last ? `. ${number(last.in)} served, ${number(last.waiting)} in queue, ${number(last.failed)} failed` : ''}`;
    }
    // (ai) What the rows can't say: why nothing can be started, or that the last measurement did not finish.
    const note = state.running && single ? 'An individual test is in progress. Measurements are unavailable until it is complete. See Advanced for its status.'
        : !state.running && live && !single && live.state === 'failed' ? `The last measurement failed. ${live.error || ''}`
            : !state.running && live && !single && live.state === 'stopped' ? 'The last measurement was stopped. Results for completed pages were saved.' : '';
    $('tune-note').textContent = note;
    $('tune-note').hidden = !note;
    if (!single) return;

    if (live.command === 'page') {
        return box.replaceChildren(h('p', { class: 'quiet' }, state.running ? 'Measuring the baseline…' : live.state === 'done' ? 'Baseline measurement complete.' : `Baseline measurement did not complete. ${live.error || ''}`));
    }
    const names = live.scenarios || [];
    const parts = [];
    if (state.running) {
        parts.push(h('p', { class: 'quiet' }, `Elapsed: ${span(state.now - live.started)}. ${steps(live)}${wording(live.current || 'Starting')}`));
    } else {
        const ended = { done: 'Test complete.', stopped: 'Test stopped. No results were saved.', failed: `Test failed. ${live.error || ''}` };
        parts.push(h('p', { class: 'quiet' }, ended[live.state] || 'No test is running.'));
    }
    if (last) {
        if (!state.running && names.length > 1) parts.push(h('div', {}, `Last configuration: ${wording(live.current)}`));
        parts.push(...crowdNow(live));
    } else if (state.running) parts.push(h('p', {}, live.command === 'workers' ? 'Measuring capacity…' : 'Starting servers…'));
    box.replaceChildren(...parts);
}

// --- charts -----------------------------------------------------------------

function showTip(x, y, rows, title) {
    const tip = $('tip');
    tip.replaceChildren(title ? h('div', {}, title) : '', ...rows.map((r) => h('div', {},
        r.color ? h('span', { class: 'key line', style: `background:${r.color}` }) : null, h('strong', {}, r.value), r.name)));
    tip.hidden = false;
    const size = tip.getBoundingClientRect();
    tip.style.left = `${Math.max(8, Math.min(x + 14, innerWidth - size.width - 8))}px`;
    tip.style.top = `${Math.max(8, Math.min(y + 14, innerHeight - size.height - 8))}px`;
}
const hideTip = () => { $('tip').hidden = true; };

function ticks(max, count = 4) {
    const rough = Math.max(max, 1) / count;
    const power = 10 ** Math.floor(Math.log10(rough));
    const step = Math.max(1, [1, 2, 5, 10].find((n) => n * power >= rough) * power);
    return Array.from({ length: Math.ceil(Math.max(max, 1) / step) + 1 }, (_, i) => i * step);
}

const legend = (items, line) => h('div', { class: 'legend' }, items.map((s) => h('span', {}, h('span', { class: line ? 'key line' : 'key', style: `background:${s.color}` }), s.name)));

function lineChart(series, { total = 0, label, xMax = 0, yMax = 0 }) {
    const [W, H, L, R, T, B] = [640, 260, 46, 12, 16, 40];
    const end = Math.max(xMax, 1, ...series.map((s) => s.points[s.points.length - 1][0]));
    const yTicks = ticks(Math.max(yMax, total, ...series.flatMap((s) => s.points.map((p) => p[1]))));
    const top = yTicks[yTicks.length - 1];
    const x = (v) => L + (v / end) * (W - L - R);
    const y = (v) => H - B - (v / top) * (H - T - B);
    const svg = h('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', tabindex: '0', 'aria-label': `${label}. Use the left and right arrow keys to read values.` });
    for (const v of yTicks) {
        svg.append(h('line', { x1: L, x2: W - R, y1: y(v), y2: y(v), stroke: v ? 'var(--grid)' : 'var(--axis)' }),
            h('text', { x: L - 8, y: y(v) + 4, 'text-anchor': 'end' }, number(v)));
    }
    for (const v of ticks(end, 6).filter((v) => v <= end)) svg.append(h('text', { x: x(v), y: H - B + 18, 'text-anchor': 'middle' }, String(v)));
    svg.append(h('text', { x: (L + W - R) / 2, y: H - 4, 'text-anchor': 'middle' }, 'Seconds since first arrival'));
    if (total) {
        svg.append(h('line', { x1: L, x2: W - R, y1: y(total), y2: y(total), stroke: 'var(--ink-2)', 'stroke-width': 1.5, 'stroke-dasharray': '6 4' }),
            h('text', { x: W - R, y: y(total) - 5, 'text-anchor': 'end' }, `All visitors: ${number(total)}`));
    }
    for (const s of series) {
        svg.append(h('path', { d: s.points.map((p, i) => `${i ? 'L' : 'M'}${x(p[0]).toFixed(1)} ${y(p[1]).toFixed(1)}`).join(''),
            fill: 'none', stroke: s.color, 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
        const last = s.points[s.points.length - 1];
        svg.append(h('circle', { cx: x(last[0]), cy: y(last[1]), r: 4, fill: s.color, stroke: 'var(--surface)', 'stroke-width': 2 }));
    }
    const hair = h('line', { y1: T, y2: H - B, stroke: 'var(--ink-2)', visibility: 'hidden' });
    svg.append(hair);

    let at = 0;
    const read = (second, px, py) => {
        at = Math.max(0, Math.min(Math.round(second), Math.floor(end)));
        hair.setAttribute('x1', x(at));
        hair.setAttribute('x2', x(at));
        hair.setAttribute('visibility', 'visible');
        const box = svg.getBoundingClientRect();
        showTip(px ?? box.left + (x(at) / W) * box.width, py ?? box.top + 20, series.map((s) => {
            const point = s.points.filter((p) => p[0] <= at + 0.5).pop() || [0, 0];
            return { name: s.name, value: number(point[1]), color: s.color };
        }), `${at} s`);
    };
    const leave = () => { hair.setAttribute('visibility', 'hidden'); hideTip(); };
    svg.addEventListener('pointermove', (e) => {
        const box = svg.getBoundingClientRect();
        read((((e.clientX - box.left) / box.width) * W - L) / (W - L - R) * end, e.clientX, e.clientY);
    });
    svg.addEventListener('pointerleave', leave);
    svg.addEventListener('blur', leave);
    svg.addEventListener('focus', () => { if (svg.matches(':focus-visible')) read(at); });
    svg.addEventListener('keydown', (e) => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        e.preventDefault();
        read(at + (e.key === 'ArrowRight' ? 1 : -1));
    });
    return h('div', {}, series.length > 1 ? legend(series, true) : null, svg);
}

function barChart(results) {
    const most = Math.max(...results.map(([, r]) => r.visitors));
    return h('div', {}, legend([{ name: 'Served', color: 'var(--s1)' }, { name: 'Failed', color: 'var(--bad)' }]), results.map(([name, r]) => {
        const failed = r.visitors - r.got_in;
        const part = (n, fill) => (n ? h('span', { style: `width:${(n / most) * 100}%;background:${fill}` }) : null);
        const row = h('div', { class: 'bar-row', tabindex: '0', 'aria-label': `${name}: ${number(r.got_in)} served, ${number(failed)} failed` },
            h('span', {}, name), h('strong', {}, number(r.got_in)), h('div', { class: 'bar' }, part(r.got_in, 'var(--s1)'), part(failed, 'var(--bad)')));
        const rows = [{ name: 'served', value: number(r.got_in), color: 'var(--s1)' }, { name: 'failed', value: number(failed), color: 'var(--bad)' }];
        row.addEventListener('pointermove', (e) => showTip(e.clientX, e.clientY, rows, name));
        row.addEventListener('pointerleave', hideTip);
        row.addEventListener('focus', () => { const b = row.getBoundingClientRect(); if (row.matches(':focus-visible')) showTip(b.left, b.bottom - 10, rows, name); });
        row.addEventListener('blur', hideTip);
        return row;
    }));
}

const table = (heads, rows) => h('div', { class: 'scroll' }, h('table', {},
    h('thead', {}, h('tr', {}, heads.map((c) => h('th', { scope: 'col' }, c)))),
    h('tbody', {}, rows.map((r) => h('tr', {}, r.map((c) => h('td', {}, String(c))))))));

// --- results ----------------------------------------------------------------

function goal(r, settings) {
    if (r.got_in < r.visitors) return '✕ Not met';
    return r.visitors >= 1000 && settings.ramp <= 10 ? '✓ Met' : 'All served, below target load';
}

function drawRun(file, limits) {
    const data = loaded[file];
    const settings = data.settings || {};
    const results = Object.entries(data.results).map(([name, r]) => [wording(name), r, color(name)]);
    const metric = $('metric').value;
    const timed = results.filter(([, r]) => r.timeline && r.timeline.length);
    const box = h('div', {}, h('h3', {}, runLabel(runs.find((r) => r.file === file))), h('h3', {}, 'Served and failed'),barChart(results), h('h3', {}, `${METRICS[metric]} over time`));
    if (timed.length) {
        box.append(lineChart(timed.map(([name, r, hue]) => ({ name, color: hue, points: r.timeline.map((p) => [p.t, p[metric]]) })),
            { total: metric === 'in' ? settings.visitors : 0, label: `${METRICS[metric]} over time`, ...limits }));
        const longest = Math.ceil(Math.max(...timed.map(([, r]) => r.timeline[r.timeline.length - 1].t)));
        const times = Array.from({ length: Math.floor(longest / 5) + 2 }, (_, i) => Math.min(i * 5, longest));
        box.append(h('details', {}, h('summary', {}, 'View as table'),table(['Second', ...timed.map(([name]) => name)],
            [...new Set(times)].map((t) => [t, ...timed.map(([, r]) => number((r.timeline.filter((p) => p.t <= t + 0.5).pop() || { [metric]: 0 })[metric]))]))));
    } else box.append(h('p', { class: 'quiet' }, 'Timeline data is not available for this test.'));

    box.append(h('h3', {}, 'Visitor results'), table(
        ['Configuration', 'Goal', 'Served', 'Over 95% limit', ...TIMES, 'Failures'],
        results.map(([name, r]) => [name, goal(r, settings), `${number(r.got_in)} of ${number(r.visitors)}`, tooSlow(r), both(r, 'line'), both(r, 'page'), both(r, 'whole'), seconds(r.last_in),
            Object.entries(r.failures).map(([why, n]) => `${wording(why)}: ${number(n)}`).join(', ') || 'None'])), timesExplained());

    const gate = results.filter(([, r]) => r.floodgate);
    if (gate.length) {
        box.append(h('h3', {}, 'Floodgate performance per request'), table(['Configuration', 'Average', '95th percentile', 'Lock wait', 'Peak worker utilization'],
            gate.map(([name, { floodgate: g }]) => [name, `${g.total.toFixed(0)} ms`, `${g.total_p95.toFixed(0)} ms`, `${g.waiting.toFixed(1)} ms`, `${g.peak_busy.toFixed(0)}%`])));
    }
    // (ai) Older runs saved their options but not the addresses.
    const about = data.about || { target: 'Sample site', visitors: settings.visitors, ramp: settings.ramp, queue: { rate: settings.rate, burst: settings.burst },
        site_workers: settings.site_workers, work_ms: settings.work_ms, page: settings.page || 'slow', floodgate: data.floodgate };
    box.append(h('details', {}, h('summary', {}, 'Test configuration'),settingsList(about)));
    return box;
}

const when = (time) => new Date(time * 1000).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

function runLabel(run) {
    const page = run.page && run.page !== 'slow' ? `, ${(PAGES[run.page] || run.page).toLowerCase()}` : '';
    return `${when(run.saved)}: ${wording(run.target)}${page}, ${number(run.visitors)} visitors in ${run.ramp} s, ${run.all_in} of ${run.setups} configurations served all visitors`;
}

async function drawResults() {
    hideTip();
    if (!runs.length) return $('results').replaceChildren(h('p', { class: 'quiet' }, 'No saved results.'));
    const files = [...new Set([$('run').value, $('versus').value].filter(Boolean))];
    for (const file of files) loaded[file] ||= await api(`/results/${file}`);
    const metric = $('metric').value;
    const timelines = files.flatMap((f) => Object.values(loaded[f].results).map((r) => r.timeline || []).filter((t) => t.length));
    // (ai) Two runs side by side share their scales, or the comparison would mislead.
    const limits = files.length > 1 && timelines.length ? {
        xMax: Math.max(...timelines.map((t) => t[t.length - 1].t)),
        yMax: Math.max(...timelines.flatMap((t) => t.map((p) => p[metric])), ...(metric === 'in' ? files.map((f) => loaded[f].settings.visitors) : [])),
    } : {};
    $('results').replaceChildren(h('div', { class: files.length > 1 ? 'runs two' : 'runs' }, files.map((f) => drawRun(f, limits))));
}

async function loadRuns(select) {
    runs = await api('/results');
    const [run, versus] = [$('run').value, $('versus').value];
    const options = () => runs.map((r) => h('option', { value: r.file }, runLabel(r)));
    $('run').replaceChildren(...options());
    $('versus').replaceChildren(h('option', { value: '' }, 'None'),...options());
    if (runs.length) $('run').value = select || run || runs[0].file;
    $('versus').value = versus;
    await drawResults();
}

// --- keep it going ------------------------------------------------------------

async function poll() {
    let wait = 5000;
    try {
        const was = state.running;
        const [savedBefore, partBefore] = [state.live?.saved, state.live?.plan?.at];
        state = await api('/state');
        if (state.running) wait = 1000;
        hideTipIfLive();
        drawNow();
        if (info && was !== state.running) {
            drawForm();
            if (was) {
                info = await api('/info'); // (ai) for the new one-visitor times
                const saved = state.live && state.live.saved;
                await loadRuns(saved && saved.startsWith('results-') ? saved : null);
                await loadTunes();
            }
        }
        // (ai) A run over several rows saves each one as it finishes, so fill the card in as it goes.
        if (info && state.running && was && state.live?.saved && state.live.saved !== savedBefore) await loadTunes();
        if (info && (was !== state.running || state.live?.plan?.at !== partBefore)) {
            if (state.running && state.live?.plan) {
                // (ai) Show the conditions of the running test, even if it was started somewhere else.
                const about = state.live.about;
                for (const key of CONDITIONS) if (about[key]) $('tune')[key].value = about[key];
            }
            await showCard();
        } else if (info && state.running && state.live?.plan) {
            // (ai) Only the row being measured changes. The others are left alone, so they can be read in peace.
            const ms = state.live.plan.pages[state.live.plan.at];
            if (opened.has(ms)) drawAnswer(ms);
        }
        drawSettings();
    } catch (e) {
        problem(e.message);
    }
    clearTimeout(poll.timer);
    poll.timer = setTimeout(poll, wait);
}

/** The live chart is redrawn every second, so a tooltip over it would be left behind. */
function hideTipIfLive() {
    if (state.running && $('now').matches(':hover')) hideTip();
}

form.addEventListener('input', (e) => {
    if (e.target.name === 'target') useTargetDefaults();
    drawForm();
    drawSettings();
});
form.addEventListener('submit', async (e) => {
    e.preventDefault();
    problem('');
    const data = chosen();
    if (info.targets[data.target].managed && !data.only.length) return problem('Select at least one configuration to test.');
    $('start').disabled = true;
    try {
        await api('/start', data);
    } catch (error) {
        problem(error.message);
    }
    drawForm();
    await poll();
});
$('tune').addEventListener('input', () => showCard().catch((e) => problem(e.message)));
$('tune').addEventListener('submit', (e) => e.preventDefault());
$('tune-start').addEventListener('click', (e) => {
    e.target.disabled = true;
    tune(e.target.dataset.pages.split(' '));
});
for (const id of ['run', 'versus', 'metric']) $(id).addEventListener('change', () => drawResults().catch((e) => problem(e.message)));

$('now-stop').append(stopButton());

(async () => {
    try {
        info =await api('/info');
        fillForm();
        drawForm();
        await Promise.all([loadRuns(), loadTunes()]);
    } catch (e) {
        problem(e.message);
    }
    poll();
})();
