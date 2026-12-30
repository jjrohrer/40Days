// (ai) npm test
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as m from './model.js';

const page = { id: 1, name: 'Login', path: '/login' };
const surge = (visitors, ok, more = {}) => ({ page_id: 1, workers: 8, visitors, ok: ok ? 1 : 0, errors: 0, p95: ok ? 0.5 : 3.4, longest: ok ? 0.6 : 3.5, waited: 0, last_in: 10,
    reasons: ok ? [] : [{ what: 'most', seconds: 3.4, limit: 1.8 }], ...more });
const run = (surges, more = {}) => ({ id: 1, from_run_id: 1, state: 'done', gates: [], surges,
    settings: { goal: 1000, seconds: 10, pattern: 'rush', rules: [1, 2, 2, 4], workers: [8], sizes: m.ladder(1000), pages: [page] },
    results: [{ page_id: 1, status: 'tested', baseline: 0.5, limits: [1.8, 3.6], cost: null, server: null }], ...more });
const show = m.num;

test('ladder follows the goal', () => {
    assert.deepEqual(m.ladder(1000), [10, 25, 50, 100, 250, 500, 1000]);
    assert.deepEqual(m.ladder(3000), [10, 25, 50, 100, 250, 500, 1000, 2000, 3000]);
    assert.deepEqual(m.ladder(5), [5]);
});

test('the halfway test decides what a page handles', () => {
    const r = run([surge(500, true), surge(1000, false), surge(750, true)]);
    const p = m.pageIn(r, page);
    assert.equal(p.most, 750);
    assert.deepEqual(m.cell(r, p, 8, show), { cls: 'v6', text: '750', tip: '' });
    assert.equal(p.firstFail.visitors, 1000);
    assert.equal(m.nowCell(r, p).text, 'Failed: responses too slow');
    assert.match(m.forecastCell(r, p).full, /per minute$/);
});

test('a page behind Floodgate that passes', () => {
    const r = run([surge(1000, true, { waited: 998, last_in: 40 })], {});
    r.settings.pages = [{ ...page, admits: 1500 }];
    const p = m.pageIn(r, page);
    assert.equal(m.nowCell(r, p).full, '40 s, Floodgate at 1,500 per minute');
    assert.equal(m.forecastCell(r, p).text, '–');
    assert.deepEqual(m.verdict(r, [p], false), ['Yes: the page can handle 1,000 visitors in 10 seconds.', 'Login passes because visitors wait in Floodgate.']);
});

test('a stopped run claims nothing', () => {
    const r = run([surge(10, true), surge(25, true)], { state: 'stopped' });
    const p = m.pageIn(r, page);
    assert.equal(m.cell(r, p, 8, show).text, 'At least 25');
    assert.equal(m.nowCell(r, p).text, 'Not tested');
    assert.match(m.verdict(r, [p], false)[0], /^Not known yet/);
});

test('calibration: assumed, not needed, and Floodgate times', () => {
    const r = run([surge(10, true, { workers: 1 }), surge(25, false, { workers: 1 }), surge(25, false, { workers: 2 }), surge(25, true, { workers: 4 }), surge(1000, true, { workers: 4 })]);
    r.settings.workers = [1, 2, 4, 8];
    const p = m.pageIn(r, page);
    assert.equal(m.cell(r, p, 1, show).text, '10');
    assert.equal(m.cell(r, p, 2, show).cls, 'v1 guess');
    assert.equal(m.cell(r, p, 4, show).cls, 'ok');
    assert.equal(m.cell(r, p, 8, show).text, 'Not needed');
    assert.equal(m.gateCell(r, p, 8).text, 'Not needed');
    assert.ok(m.gateCell(r, p, 1).guess);
    r.gates = [{ page_id: 1, workers: 1, needed: 1, rate: 55, seconds: 1100, complete: 0 }];
    assert.deepEqual(m.gateCell(r, p, 1).text, '18 min 20 s');
    assert.ok(m.gateCell(r, p, 1).part);
});

test('the forecast never exceeds what the server showed it can do', () => {
    // (ai) From a real run: the server delivered about 21 pages a second while it was behind.
    const timeline = [[0, 0, 0], [1.5, 43, 36], [4.6, 91, 112], [7.6, 94, 146], [10.6, 22, 228], [11.6, 0, 250]].map(([t, loading, n]) => ({ t, loading, in: n }));
    const slow = surge(250, false, { workers: 5, timeline });
    assert.equal(Math.round(m.busySpeed(slow, 5)), 1266);
    const r = run([surge(100, true, { workers: 5 }), slow]);
    r.settings.workers = [5];
    r.results[0].baseline = 0.081;
    assert.equal(m.estimate(r, m.pageIn(r, page), 5), 555);
    delete slow.timeline;
    assert.equal(m.estimate(r, m.pageIn(r, page), 5), 1520);
    assert.equal(m.busySpeed({ timeline: timeline.slice(0, 2) }, 5), 0);
});

test('limits that round to the same number get more decimals', () => {
    assert.equal(m.versus(1.903, 1.9), '1.903 s, limit 1.900 s');
    assert.equal(m.versus(3.4, 1.8), '3.4 s, limit 1.8 s');
});

test('runs with other settings are not compared', () => {
    const a = run([]), b = run([]);
    assert.equal(m.difference(a, b), '');
    b.settings.pattern = 'even';
    assert.equal(m.difference(a, b), 'Even');
});
