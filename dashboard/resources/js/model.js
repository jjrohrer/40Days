// (ai) Turns saved runs into what the report card says. No page code here, so it can be tested on its own (npm test).

export const SHAPES = [
    ['even', 'Even', 'The same number every second. Best for comparing runs.', [100, 100, 100, 100, 100, 100, 100, 100, 100, 100]],
    ['random', 'Random', 'Independent visitors at a steady average rate, with natural clusters and gaps.', [104, 91, 118, 97, 83, 109, 96, 112, 88, 102]],
    ['wave', 'Wave', 'Builds up to a peak in the middle, then falls away.', [10, 33, 84, 157, 214, 214, 157, 84, 33, 10]],
    ['rush', 'Sharp rush', 'Most arrive right after a shared start, followed by latecomers. Suggested.', [171, 281, 189, 126, 85, 57, 38, 26, 17, 11]],
    ['once', 'All at once', 'Everyone in the first second. The hardest case.', [1000, 0, 0, 0, 0, 0, 0, 0, 0, 0]],
];
export const shapeName = (id) => (SHAPES.find((s) => s[0] === id) || SHAPES[3])[1];

export const num = (n) => Number(n).toLocaleString('en-US');
export const secs = (n) => `${n.toFixed(n < 0.1 ? 2 : 1)} s`;
export const baseText = (n) => `${n.toFixed(n < 0.01 ? 3 : 2)} s`;
export const waitText =(m) => {
    if (m >= 57) { const h = Number((m / 60).toFixed(1)); return `${h}${h === 1 ? ' hour' : ' hours'}`; }
    if (m >= 5) return `${Math.round(m)} min`;
    const s = Math.max(15, Math.round(m * 12) * 5);
    return s >= 60 ? `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ''}` : `${s} s`;
};
/** A measured time, so to the second. */
export const servedText = (seconds) => {
    const s = Math.round(seconds);
    return s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ''}` : waitText(s / 60);
};
export const rough = (n) => num(n >= 1000 ? Math.round(n / 100) * 100 : n >= 100 ? Math.round(n / 10) * 10 : n);
/** A time and its limit, with enough decimals to tell them apart. */
export const versus = (value, limit) => {
    let d = 1;
    while (d < 3 && value.toFixed(d) === limit.toFixed(d)) d++;
    return `${value.toFixed(d)} s, limit ${limit.toFixed(d)} s`;
};

const SIZES = [10, 25, 50, 100, 250, 500, 1000];
/** The surges of an Auto test. ReportCard.php has the same list. */
export const ladder = (goal) => {
    const sizes = SIZES.filter((n) => n < goal);
    for (let n = 2000; n < goal; n *= 2) sizes.push(n);
    return [...sizes, goal];
};

const KINDS = { ConnectionResetError: 'connection reset', ConnectionRefusedError: 'connection refused', BrokenPipeError: 'connection closed', RemoteDisconnected: 'connection closed',
    OSError: 'connection error', SSLError: 'secure connection failed', gaierror: 'address not found', 'unexpected page': 'proof text missing', 'still in line at the end': 'still in line at the end' };
export const kindText = (kind) => KINDS[kind] || kind.replace(/^gave up after (\d+)s/, 'timed out after $1 s').replace(/^(\S+) is not a local address$/, 'sent to $1, which was not confirmed for this test');

const errorText = (surge) => {
    const kinds = Object.entries((surge.reasons.find((r) => r.what === 'errors') || { kinds: {} }).kinds).sort((a, b) => b[1] - a[1]).map(([kind]) => kindText(kind));
    return `${num(surge.errors)}${surge.errors ? ` (${[...new Set(kinds)].join(', ')})` : ''}`;
};
export { errorText };

/** The first reason a surge failed. */
export const reasonText = (surge) => {
    const [r] = surge.reasons;
    if (!r) return '';
    switch (r.what) {
        case 'errors': return `${errorText(surge).replace(' (', surge.errors === 1 ? ' error (' : ' errors (')}`;
        case 'most': return `95% took up to ${versus(r.seconds, r.limit)}`;
        case 'all': return `Slowest took ${versus(r.seconds, r.limit)}`;
        case 'waiting page': return `The waiting page took over ${secs(r.limit)} for ${num(r.count)} visitors`;
        case 'rising': return `Response times kept rising, from ${secs(r.from)} to ${secs(r.to)}`;
        default: return `Stopped with ${num(r.count)} visitors still waiting`;
    }
};

/** Processor, database, Redis and other waiting in milliseconds, and memory in MB. Null when the site doesn't report it. */
export const costOf = (cost) => {
    if (!cost) return null;
    const processor = Math.min(cost.total, cost.boot + cost.cpu);
    return [processor, cost.db, cost.redis, Math.max(0, cost.total - processor - cost.db - cost.redis), cost.memory_mb];
};

/** One page in one run: what each number of workers handled, and where it failed. */
export function pageIn(run, page) {
    const goal = run.settings.goal;
    const frozen = run.settings.pages.find((p) => p.id === page.id) || page;
    const result = run.results.filter((r) => r.page_id === page.id).pop() || null;
    const surges = run.surges.filter((s) => s.page_id === page.id).sort((a, b) => a.visitors - b.visitors);
    const by = {};
    let most = 0;
    for (const w of run.settings.workers) {
        const own = surges.filter((s) => s.workers === w);
        if (most === goal || !own.length) continue; // (ai) not needed, or not reached
        const passed = Math.max(0, ...own.filter((s) => s.ok).map((s) => s.visitors));
        most = Math.max(most, passed);
        by[w] = { most, assumed: !passed && most > 0, open: most < goal && !own.some((s) => !s.ok), failed: own.find((s) => !s.ok) || null };
    }
    const last = surges[surges.length - 1] || null;
    const gated = surges.some((s) => s.waited > 0);
    return { id: page.id, name: page.name, path: page.path, key: page.key, frozen, result, surges, by, most, last, gated, passed: most === goal,
        // (ai) A page counts as tested once it reached the goal or failed. Anything less says too little.
        settled: most === goal || (surges.some((s) => !s.ok) && (run.state === 'done' || run.settings.workers.length === 1 || !!by[run.settings.workers[run.settings.workers.length - 1]])),
        firstFail: surges.find((s) => !s.ok) || null, admits: frozen.admits || null, tested: surges.length > 0,
        overBy: (s) => Math.max(s.errors ? 9 : 0, s.p95 && result ? s.p95 / result.limits[0] : 0, s.longest && result ? s.longest / result.limits[1] : 0) };
}

/** Pages a minute the server delivered while more visitors were loading than it has workers. 0 if that lasted under 3 seconds. */
export function busySpeed(surge, workers) {
    let served = 0, seconds = 0;
    (surge.timeline || []).forEach((now, i, all) => {
        const before = all[i - 1];
        if (!before || before.loading <= workers || now.loading <= workers) return;
        served += now.in - before.in;
        seconds += now.t - before.t;
    });
    return seconds >= 3 ? 60 * served / seconds : 0;
}

/** Estimated admit rate per minute, from the page's response time, the number of workers and the speed seen in this run. Not a test result. */
export function estimate(run, p, workers) {
    if (!p.result || !p.result.baseline || !workers) return null;
    const cores = p.result.server ? p.result.server.cores : Infinity;
    const at = (w) => 60 * (p.key === 'cpu' ? Math.min(w, cores || Infinity) : w) / p.result.baseline;
    // (ai) 0.41 is what held for most pages measured on this Mac, corrected for the extra worker PHP used to run. A page's own Floodgate tests in this run are a better guide.
    const known = run.gates.filter((g) => g.page_id === p.id && g.rate).map((g) => g.rate / at(g.workers)).sort((a, b) => a - b);
    const share = known.length ? known[Math.floor(known.length / 2)] : 0.41;
    // (ai) Workers can slow each other down, so a server may never reach that speed. In five earlier tunes the safe rate was 43 to 45% of
    // the speed the server really delivered.
    const seen = Math.max(0, ...p.surges.filter((s) => s.workers === workers && !s.ok).map((s) => busySpeed(s, workers)));
    const rate = seen ? Math.min(share * at(workers), 0.44 * seen) : share * at(workers);
    return Math.max(1, Math.round(rate / 5) * 5);
}

const greens = (minutes) => `g${minutes < 1 ? 5 : minutes < 4.9 ? 4 : minutes < 14 ? 3 : minutes < 57 ? 2 : 1}`;
const na = (text) => ({ cls: 'na', text });

/** Red for a failure, darker the further it is from the goal. */
export function box(run, most, assumed, show) {
    const { goal, sizes } = run.settings;
    if (most === goal) return { cls: 'ok', text: `✓ ${show(most)}` };
    const shade = Math.min(6, Math.round(sizes.filter((n) => n <= most).length * 6 / Math.max(1, sizes.length - 1)));
    return { cls: `v${shade}${assumed ? ' guess' : ''}`, text: most ? show(most) : `Under ${show(sizes[0])}`, tip: assumed ? 'Passed with fewer workers; not tested again' : '' };
}

export function cell(run, p, workers, show) {
    const at = p.by[workers];
    if (at && at.open) return na(run.state === 'running' ? 'Testing…' : at.most ? `At least ${show(at.most)}` : 'Not tested');
    if (at) return box(run, at.most, at.assumed, show);
    return na(p.passed ? 'Not needed' : run.state === 'running' && !(p.result && p.result.status !== 'tested') ? 'Waiting' : 'Not tested');
}

/** Calibration: the time with Floodgate for one number of workers. */
export function gateCell(run, p, workers) {
    const test = run.gates.filter((g) => g.page_id === p.id && g.workers === workers).pop();
    if (test && test.needed && !test.rate) return { cls: 'v0', text: 'No safe rate', tested: true };
    if (test && !test.needed) return na('Not needed');
    if (test) return { cls: greens(test.seconds / 60) + (test.complete ? '' : ' part'), text: servedText(test.seconds), rate: test.rate, tested: true, part: !test.complete };
    const at = p.by[workers];
    if (p.passed && (!at || at.most === run.settings.goal)) return na('Not needed');
    if (!at || at.open) return na('Not tested');
    const rate = estimate(run, p, workers);
    return rate ? { cls: `${greens(run.settings.goal / rate)} guess`, text: waitText(run.settings.goal / rate), rate, guess: true } : na('Not tested');
}

/** Target: the measured time to serve everyone, with the site as it was. */
export function nowCell(run, p) {
    const end = p.last;
    if (!end || !p.settled) return na('Not tested');
    if (end.ok) return { cls: greens(end.last_in / 60), text: servedText(end.last_in), full: `${servedText(end.last_in)}${p.gated ? `, Floodgate${p.admits ? ` at ${num(p.admits)} per minute` : ' on'}` : ''}` };
    const text = end.visitors < run.settings.goal ? `Failed at ${num(p.firstFail.visitors)} visitors` : end.errors ? 'Failed: errors' : end.reasons.some((r) => r.what === 'waiting page') ? 'Failed: waiting page too slow' : 'Failed: responses too slow';
    return { cls: 'v4', text, full: text };
}

/** Target: what to expect if Floodgate were added to a page that fails. */
export function forecastCell(run, p) {
    if (p.gated) return na('–');
    if (p.passed) return na('Not needed');
    if (!p.settled) return na('Not tested');
    const rate = estimate(run, p, run.settings.workers[0]);
    if (!rate) return na('Needs the number of PHP workers');
    return { cls: `${greens(run.settings.goal / rate)} guess`, text: waitText(run.settings.goal / rate), full: `${waitText(run.settings.goal / rate)}, at about ${rough(rate)} per minute`, guess: true };
}

export const rank = (p, workers) => (!p.settled ? 1e9 : p.by[workers].most * 100 - (p.firstFail ? Math.min(99, p.overBy(p.firstFail)) : 0));

const PLACES = ['on the processor', 'in the database', 'in Redis', 'on other waiting, not the processor, database or Redis'];

/** The answer in one line, then the first thing to fix. */
export function verdict(run, pages, calibration) {
    const { goal, seconds, workers } = run.settings;
    const crowd = `${num(goal)} visitors in ${num(seconds)} seconds`;
    const checked = pages.filter((p) => p.settled);
    const failing = checked.filter((p) => !p.passed);
    if (!checked.length) return [run.state === 'running' ? '' : 'Not known yet: no page was fully tested.', ''];
    if (calibration) return [`${checked.length - failing.length} of ${checked.length} pages reach the goal without Floodgate, with up to ${workers[workers.length - 1]} workers.`, ''];
    const first = [...failing].sort((a, b) => rank(a, workers[0]) - rank(b, workers[0]))[0];
    const cost = first && costOf(first.result.cost);
    const top = cost ? cost.slice(0, 4).indexOf(Math.max(...cost.slice(0, 4))) : -1;
    const waiting = checked.filter((p) => p.passed && p.gated).map((p) => p.name);
    return [
        failing.length ? `No: ${pages.length === 1 ? 'the page' : `${failing.length} of ${checked.length} pages tested`} cannot handle ${crowd}.`
            : checked.length < pages.length ? `Not known yet: only ${checked.length} of ${pages.length} pages were tested.` : pages.length === 1 ? `Yes: the page can handle ${crowd}.` : `Yes: every page can handle ${crowd}.`,
        [first && (cost ? `Fix first: ${first.name}, which spends most of its time ${PLACES[top]} (${num(Math.round(cost[top]))} ms).` : `Fix first: ${first.name}.`),
            waiting.length && `${waiting.join(' and ')} ${waiting.length > 1 ? 'pass' : 'passes'} because visitors wait in Floodgate.`].filter(Boolean).join(' '),
    ];
}

/** Why two runs can't be compared, or an empty string if they can. */
export function difference(run, older) {
    const [a, b] = [run.settings, older.settings];
    if (a.goal !== b.goal || a.seconds !== b.seconds) return `${num(b.goal)} visitors in ${num(b.seconds)} seconds`;
    if (a.pattern !== b.pattern) return shapeName(b.pattern);
    if (a.rules.join() !== b.rules.join()) return 'other pass criteria';
    return run.from_run_id !== older.from_run_id ? 'another starting point' : '';
}
