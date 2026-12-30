// (ai) The report card, built from mockups/report-card-v2. The wording of results lives in model.js. Build with: npm run build
import { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { SHAPES, baseText, cell, costOf, difference, errorText, estimate, forecastCell, gateCell, ladder, nowCell, num, pageIn, rank, reasonText, rough, secs, servedText, shapeName, verdict, versus } from './model.js';

const token = document.querySelector('meta[name=csrf-token]').content;
async function api(method, path, body) {
    const response = await fetch(path, { method, headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), 'X-CSRF-TOKEN': token }, body: body && JSON.stringify(body) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(response.status === 419 ? 'Your session has expired. Reload the page and try again.' : data.message || `The request failed (error ${response.status}).`);
    return data;
}

// (ai) Reading or saving can be refused, for example in a private window. Then everything simply starts open.
const recall = (key, fallback) => { try { return localStorage.getItem(`smite-${key}`) || fallback; } catch { return fallback; } };
const remember = (key, value) => { try { localStorage.setItem(`smite-${key}`, value); } catch { /* see above */ } };

/** (ai) Keeps browsers and password managers from offering names and passwords in fields that have nothing to do with them. */
const plain = { autoComplete: 'off', 'data-1p-ignore': 'true', 'data-lpignore': 'true', 'data-bwignore': 'true' };

const dateOf = (run) => new Date(run.started_at * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
const timeOf = (run) => `${dateOf(run)}, ${new Date(run.started_at * 1000).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`;

function Fold({ id, title, closed, after, children, big }) {
    const [open, setOpen] = useState(recall(id, 'open') !== 'closed');
    const toggle = () => { remember(id, open ? 'closed' : 'open'); setOpen(!open); };
    return <section className="fold">
        <h2 className={big ? 'mid' : ''}><button type="button" className="head" onClick={toggle} aria-expanded={open}>
            <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" style={{ transform: `rotate(${open ? 90 : 0}deg)` }}><path d="M3 1l6 5-6 5z" fill="#191919" /></svg>
            {title}{!open && <span className="pill">{closed}</span>}{after}
        </button></h2>
        {open && children}
    </section>;
}

const Segments = ({ label, options, value, pick, style }) => <div className="seg" role="group" aria-label={label} style={style}>
    {options.map(([id, name]) => <button key={id} type="button" aria-pressed={id === value} onClick={() => pick(id)}>{name}</button>)}
</div>;

/** (ai) Keeps what is typed, even while it isn't a valid number, and passes on only valid values. */
function Field({ value, save, number = true, min, max, step, blank, ...rest }) {
    const [text, setText] = useState(value ?? '');
    const focused = useRef(false);
    useEffect(() => { if (!focused.current) setText(value ?? ''); }, [value]);
    const change = (e) => {
        const typed = e.target.value;
        setText(typed);
        if (!number) return save(typed);
        const n = Number(typed);
        if (typed === '' ? blank : Number.isFinite(n) && n >= min && n <= max && (step || Number.isInteger(n))) save(typed === '' ? null : n);
    };
    return <input {...plain} type={number ? 'number' : 'text'} min={min} max={max} step={step} value={text} onChange={change} onFocus={() => { focused.current = true; }}
        onBlur={() => { focused.current = false; setText(value ?? ''); }} {...rest} />;
}

function Arrivals({ pattern, pick }) {
    return <Fold id="arrivals" title="How do visitors arrive?" closed={shapeName(pattern)} after={<span className="aside">Used for all sites</span>}>
        <div className="patterns">
            {SHAPES.map(([id, name, about, counts]) => { const top = Math.max(...counts); return <label key={id} className={id === pattern ? 'pattern on' : 'pattern'}>
                <span className="name"><input type="radio" name="pattern" checked={id === pattern} onChange={() => pick(id)} /> {name}</span>
                <span className="bars" aria-hidden="true">{counts.map((n, i) => <span key={i} style={{ height: `${Math.round(100 * n / top)}%` }} />)}</span>
                <span className="about">{about}</span>
                <span className="peak">Busiest second: <strong>{id === 'even' || id === 'once' ? '' : 'about '}{num(top)}</strong> visitors</span>
            </label>; })}
        </div>
        <p className="note" style={{ margin: '0 0 10px' }}>Each chart shows 1,000 visitors over 10 seconds, as an example. The charts use different scales, so compare the busiest second.</p>
    </Fold>;
}

function AddSite({ done, cancel, fail }) {
    const [name, setName] = useState(''), [address, setAddress] = useState('');
    const add = async (e) => { e.preventDefault(); try { done((await api('POST', '/sites', { name: name.trim(), address: address.trim() })).id); } catch (error) { fail(error.message); } };
    return <form className="box row" onSubmit={add}>
        <label>Name <input {...plain} type="text" value={name} onChange={(e) => setName(e.target.value)} required autoFocus style={{ width: 180 }} /></label>
        <label>Address <input {...plain} type="url" value={address} onChange={(e) => setAddress(e.target.value)} required placeholder="https://" style={{ width: 340 }} /></label>
        <button type="submit" className="primary">Add</button><button type="button" onClick={cancel}>Cancel</button>
    </form>;
}

function Pages({ site, change, reload, fail }) {
    const [path, setPath] = useState('');
    const pages = site.pages.filter((p) => !p.removed);
    const add = async (e) => { e.preventDefault(); try { await api('POST', `/sites/${site.id}/pages`, { path: path.trim() }); setPath(''); await reload(); } catch (error) { fail(error.message); } };
    const remove = async (page) => { try { await api('DELETE', `/pages/${page.id}`); await reload(); } catch (error) { fail(error.message); } };
    return <Fold id="pages" title="Which pages do visitors arrive at?" closed={`${pages.length} ${pages.length === 1 ? 'page' : 'pages'}`}>
        {site.kind === 'calibration' ? <p style={{ margin: '4px 0 12px' }}>{pages.map((p) => p.name).join('; ')}. These pages are built into the calibration site and are tested one at a time.</p>
            : <div className="stack">
                {pages.map((p) => <div key={p.id} className="line">
                    <code className="path" title={p.path}>{p.path}</code>
                    <select aria-label={`Who can open ${p.path}`} value={p.signed ? 1 : 0} onChange={(e) => change('pages', p.id, { signed: e.target.value === '1' })}><option value={0}>Anyone</option><option value={1}>Signed-in visitors</option></select>
                    <label>Text that proves it loaded <Field number={false} value={p.proof} save={(proof) => change('pages', p.id, { proof })} style={{ width: 170 }} maxLength={200} /></label>
                    <label>Floodgate admits <Field value={p.admits} save={(admits) => change('pages', p.id, { admits })} blank min={1} max={1000000} placeholder="none" /> per minute</label>
                    <button type="button" aria-label={`Remove ${p.name}`} onClick={() => remove(p)}>Remove</button>
                </div>)}
                <form className="line" onSubmit={add}><input {...plain} type="text" value={path} onChange={(e) => setPath(e.target.value)} placeholder="/path" aria-label="Path of the page to add" required style={{ width: 130 }} /><button type="submit">Add a page</button></form>
                <p className="note" style={{ margin: 0 }}>Pages are tested one at a time. Pages for signed-in visitors need test accounts, which cannot be set up yet, so those pages are skipped. A response without the proof text counts as an error, for example when a visitor is sent to the login page instead. If a page is behind Floodgate, enter the admit rate set there; this does not change Floodgate.</p>
            </div>}
    </Fold>;
}

function Settings({ site, change, start, busy, confirming, setConfirming, startRun, ...rest }) {
    const s = site.settings, calibration = site.kind === 'calibration';
    const set = (values) => change('sites', site.id, values);
    const rule = (i, label, max) => <Field value={s.rules[i]} step="0.1" min={0.1} max={max} aria-label={label} save={(v) => set({ rules: s.rules.map((old, k) => (k === i ? v : old)) })} />;
    const host = site.address && new URL(site.address).hostname;
    return <div className="group">
        <h2 className="mid">Test settings</h2>
        <section>
            <div className="row">
                {!calibration && <label>Address <code className="path">{site.address}</code></label>}
                <label>Goal <Field value={s.goal} min={1} max={3000} save={(goal) => set({ goal })} /> visitors</label>
                <label>within <Field value={s.seconds} min={1} max={600} save={(seconds) => set({ seconds })} /> seconds</label>
                {calibration ? <label>Test up to <Field value={s.workers} min={1} max={256} save={(workers) => set({ workers })} /> PHP workers</label>
                    : <label>Server has <Field value={s.workers} blank min={1} max={100000} save={(workers) => set({ workers })} /> PHP workers</label>}
                <button type="button" className="primary" style={{ marginLeft: 'auto' }} disabled={busy} onClick={() => (site.public ? setConfirming(true) : start())}>Auto test all pages</button>
            </div>
            {confirming && <div className="confirm" role="alertdialog" aria-label="Confirm a public address">
                <p><strong>{host} is a public address.</strong> This sends up to {num(s.goal)} visitors in {num(s.seconds)} seconds to each page. Test only a site you are responsible for.</p>
                <div className="row">
                    <label>Other addresses visitors are sent to, such as Floodgate <Field number={false} value={(s.hosts || []).join(', ')} placeholder="none" style={{ width: 260 }}
                        save={(text) => set({ hosts: text.split(/[\s,]+/).filter((h) => /^[A-Za-z0-9.-]+$/.test(h)) })} /></label>
                    <button type="button" className="primary" onClick={() => start(host.toLowerCase())}>Test {host}</button><button type="button" onClick={() => setConfirming(false)}>Cancel</button>
                </div>
            </div>}
            <p className="note">Visitors in the next test: {ladder(s.goal).map(num).join(', ')}.{!calibration && ' After a failure, one halfway test.'}</p>
            {!calibration && <p className="note" style={{ marginTop: 2 }}>Enter the total number of PHP workers configured on the server. This does not change the server. On Laravel Cloud, it is the Limit in the Web workers chart, under Metrics. Keep the number fixed during a test.</p>}
        </section>
        <Pages site={site} change={change} {...rest} />
        <section>
            <h2 style={{ marginBottom: 6 }}>Pass criteria</h2>
            <div className="row wide">
                <div><strong>All pages:</strong> no errors</div>
                <div><strong>Fast pages:</strong> 95% within {rule(0, 'Seconds for 95% of fast pages', 60)} s, all within {rule(1, 'Seconds for all fast pages', 120)} s</div>
                <div><strong>Slow pages:</strong> 95% within {rule(2, 'Times baseline for 95% of slow pages', 60)}× baseline, all within {rule(3, 'Times baseline for all slow pages', 120)}× baseline</div>
            </div>
            <p style={{ margin: '10px 0 0' }}><strong>Starting point:</strong> {startRun ? <>{timeOf(startRun)}{startRun.comment && ` (${startRun.comment})`}. Its single-visitor response times are the baselines for the next test.</> : 'none yet. The first finished run becomes the starting point.'}</p>
            <p className="note" style={{ marginTop: 6 }}>Breaking any rule is a failure. The longer of the fast and slow limits applies. Limits stay the same when a page gets faster. A page added later uses the baseline from its own first run. A slow waiting page, or response times that keep rising while Floodgate admits visitors, are also failures. Time in the Floodgate queue does not count.</p>
        </section>
    </div>;
}

const Td = ({ c, full }) => <td className={c.cls} title={c.tip || undefined}>{full ? c.full || c.text : c.text}</td>;

function RunCard({ site, run, runs, pickRun, live, busy, pattern, startId, reload, fail, change, stop }) {
    const s = run.settings, calibration = site.kind === 'calibration', w0 = s.workers[0];
    const [one, setOne] = useState(false), [draft, setDraft] = useState(run.comment), [pageId, setPageId] = useState(null), [picked, setPicked] = useState(8);
    useEffect(() => { setDraft(run.comment); }, [run.id, run.comment]);
    const show = (n) => num(one ? Math.round(n / s.seconds * 10) / 10 : n), unit = one ? 'visitors per second' : `visitors per ${num(s.seconds)} seconds`;
    const pages = s.pages.map((p) => pageIn(run, p));
    const sorted = calibration ? pages : [...pages].sort((a, b) => rank(a, w0) - rank(b, w0));
    const p = pages.find((x) => x.id === pageId) || sorted[0];
    const [answer, fix] = verdict(run, pages, calibration);
    const weak = sorted[0], settled = pages.filter((x) => x.settled).length;
    const running = live && live.run === run.id;
    const goalText = `${num(s.goal)} visitors in ${num(s.seconds)} seconds`;

    const before = (x) => {
        for (const old of runs.slice(runs.indexOf(run) + 1)) {
            const y = old.settings.pages.some((q) => q.id === x.id) && pageIn(old, x);
            if (y && y.settled && !y.gated) return `. Before Floodgate: ${show(y.most)} (${dateOf(old)})`;
        }
        return '';
    };
    const why = (x) => (x.result && x.result.status !== 'tested' ? x.result.note : x.firstFail ? `At ${show(x.firstFail.visitors)}: ${reasonText(x.firstFail)}${x.result.note ? `. ${x.result.note}` : ''}`
        : x.passed ? `Nothing${x.gated ? before(x) : ''}` : run.state === 'running' ? '' : 'Not tested: the run was stopped');
    const gateState = (x) => (!x.tested ? '' : x.gated ? `On${x.admits ? `, ${num(x.admits)} per minute` : ', rate not entered'}` : `Not seen${x.admits ? `; ${num(x.admits)} per minute was entered` : ''}`);

    const now = site.settings, max = s.workers[s.workers.length - 1];
    const differs = now.goal !== s.goal || now.seconds !== s.seconds || pattern !== s.pattern || now.rules.join() !== s.rules.join() || (startId && startId !== run.from_run_id)
        || (calibration ? now.workers < max || now.workers >= max * 2 : (now.workers || 0) !== w0)
        || JSON.stringify(site.pages.filter((x) => !x.removed).map((x) => [x.id, x.proof, !!x.signed, x.admits])) !== JSON.stringify(s.pages.map((x) => [x.id, x.proof, !!x.signed, x.admits]));
    const saveComment = async () => { try { await api('PATCH', `/runs/${run.id}`, { comment: draft }); await reload(); } catch (e) { fail(e.message); } };
    const testGate = async (workers) => { try { await api('POST', `/runs/${run.id}/gate`, { page: p.id, workers }); await reload(); } catch (e) { fail(e.message); } };

    const cost = costOf(p.result && p.result.cost), tried = [...new Set(p.surges.map((x) => x.workers))].sort((a, b) => a - b), chosen = tried.includes(picked) ? picked : tried[tried.length - 1];
    const memory = Math.min(...pages.filter((x) => x.result && x.result.cost).map((x) => x.result.cost.memory_mb)), server = pages.map((x) => x.result && x.result.server).find(Boolean);
    const room = server && server.memory && Number.isFinite(memory) ? Math.floor(server.memory / 1024 ** 2 / 2 / memory / 10) * 10 : null;
    // (ai) The run that set this page's limits: the starting point, or the page's own first run if it was added later.
    const has = (r) => r.results.some((x) => x.page_id === p.id && x.status === 'tested');
    const source = runs.find((r) => r.id === run.from_run_id && has(r)) || [...runs].reverse().find(has);
    const over = (value, limit) => (value === null ? '–' : value > limit ? versus(value, limit) : secs(value));
    const head = (n) => <th key={n} scope="col" style={{ width: calibration ? `${73 / (s.workers.length + 1)}%` : '14%' }}><b>{n || 'Handled'}</b>{!n ? 'workers not entered' : n === 1 ? 'worker' : 'workers'}</th>;
    const top = calibration && max === 256, beyond = top && <td className="x" title="More workers than this Mac has memory for">Not available</td>;

    return <div className="group run">
        <div>
            <div className="row">
                <label className="mid">Run from <select value={run.id} onChange={(e) => pickRun(Number(e.target.value))}>{runs.map((r) => <option key={r.id} value={r.id}>
                    {timeOf(r)}: {r.comment || 'no comment'}{r.state === 'running' ? ' (running)' : r.state !== 'done' ? ' (stopped early)' : ''}</option>)}</select></label>
                <input {...plain} type="text" value={draft} onChange={(e) => setDraft(e.target.value)} aria-label="Comment for this run" placeholder="What changed?" maxLength={200} style={{ flex: '1 1 240px', maxWidth: 460 }} />
                <button type="button" onClick={saveComment} disabled={draft.trim() === run.comment} style={{ fontWeight: 600 }}>{run.comment ? 'Update comment' : 'Save as snapshot'}</button>
                {run.state === 'done' && startId !== run.id && <button type="button" onClick={() => change('sites', site.id, { start_run_id: run.id })}>Use as starting point</button>}
            </div>
            {running && <Progressing live={live} stop={stop} />}
            {answer && <p className="verdict">{answer}</p>}
            {fix && <p style={{ margin: '2px 0 0', fontSize: 16 }}>{fix}</p>}
            <p style={{ margin: '8px 0 0', color: '#4a4a4a' }}>{run.state === 'done' ? 'Finished' : run.state === 'running' ? 'In progress' : 'Stopped early'}: {settled} of {pages.length} {pages.length === 1 ? 'page' : 'pages'} tested. {num(s.goal)} visitors within {num(s.seconds)} seconds, {shapeName(s.pattern)} arrivals, {calibration ? `1 to ${max} PHP workers.` : w0 ? `${num(w0)} PHP workers, as entered.` : 'number of PHP workers not entered.'}</p>
            {run.error && <p className="warn">{run.error}</p>}
            {differs && run.state !== 'running' && <p className="warn">The settings above have changed since this run. Test again to see results for them.</p>}
        </div>

        <section>
            <h2 className="big">{calibration ? 'How many visitors can each page handle without Floodgate?' : `Can each page handle ${goalText}, as the site was on ${dateOf(run)}?`}</h2>
            {!calibration && settled > 0 && <p style={{ margin: '4px 0 0', fontSize: 17 }}>Weakest page: <strong>{weak.name}, {weak.most ? show(weak.most) : `under ${show(s.sizes[0])}`} {unit}{settled < pages.length && ` (only ${settled} of ${pages.length} pages tested)`}</strong></p>}
            <div className="row" style={{ margin: '14px 0 16px', gap: '10px 28px' }}>
                <div className="key"><span className="sample">{show(100)}</span><strong style={{ fontSize: 16 }}>= most {unit} that passed</strong></div>
                <div className="key"><span className="ok" style={{ padding: '6px 14px' }}>✓</span> Passes the goal</div>
                <div className="key"><span className="reds">✕</span> Fails the goal; darker is further from it</div>
                {calibration && <div className="key"><span className="guess swatch" style={{ background: '#fad8d6' }} /> Assumed: passed with fewer workers, not tested again</div>}
                <Segments label="Show visitors" style={{ marginLeft: 'auto' }} value={one} pick={setOne} options={[[false, `Per ${num(s.seconds)} seconds`], [true, 'Per second, average']]} />
            </div>
            <table className="t">
                <thead><tr><th scope="col" style={{ width: '19%' }}>{calibration ? 'Page' : 'Page, weakest first'}</th>{s.workers.map(head)}{calibration ? top && head(512) : <><th scope="col" style={{ width: '20%' }}>Floodgate</th><th scope="col">What failed first</th></>}</tr></thead>
                <tbody>{sorted.map((x) => <tr key={x.id}>
                    <th scope="row"><button type="button" className={x.id === p.id ? 'page on' : 'page'} aria-pressed={x.id === p.id} onClick={() => setPageId(x.id)}>{x.name}</button></th>
                    {s.workers.map((w) => <Td key={w} c={cell(run, x, w, show)} />)}{calibration ? beyond : <><td>{gateState(x)}</td><td>{why(x)}</td></>}
                </tr>)}</tbody>
            </table>
            {top && <p style={{ margin: '12px 0 0', fontSize: 14 }}><strong>Why 512 is not available:</strong> {room ? `this Mac has memory for about ${num(room)} workers.` : 'it is more than this Mac has memory for.'}</p>}
            {!calibration && <p style={{ margin: '12px 0 0', fontSize: 14 }}>Each page is tested alone. Pages visited at the same time share the server, so each can handle fewer visitors than shown.</p>}
            <p className="note" style={{ marginTop: 4 }}>Surge sizes: {s.sizes.map(show).join(', ')} {unit}. {calibration ? 'After a failure, the same surge is tested with twice the workers.'
                : 'Not seen means that no visitor was sent to a waiting page; Floodgate could still be set to start only when the site is busy. After the first failure, one more surge is tested halfway between the largest pass and the failure, for example 750 between 500 and 1,000. Equal pages are ranked by errors first, then by how far they went over the limits.'} Select a page for its details.</p>
        </section>

        <section>
            <h2 className="big">How long until all {num(s.goal)} visitors are served{calibration && ' with Floodgate'}?</h2>
            <p style={{ margin: '4px 0 12px', color: '#5c5c5c' }}>Each box is the time until the last visitor is served. Floodgate is a waiting room: it lets visitors in at a set rate and holds the rest in line.</p>
            <div className="row" style={{ margin: '0 0 14px', gap: '10px 28px' }}>
                <div className="key"><span className="swatch greens" /> Tested and passed; darker is a shorter wait</div>
                {calibration && <div className="key"><span className="swatch part" style={{ background: '#d9efdf' }} /> Rate tested, finish time calculated</div>}
                <div className="key"><span className="swatch guess" style={{ background: '#d9efdf' }} /> Calculated, not tested</div>
            </div>
            <table className="t">
                <thead><tr><th scope="col" style={{ width: '19%' }}>Page</th>{calibration ? <>{s.workers.map(head)}{top && head(512)}</> : <><th scope="col" style={{ width: '40%' }}><b>Current settings</b>tested</th><th scope="col"><b>Forecast with Floodgate</b>calculated</th></>}</tr></thead>
                <tbody>{sorted.map((x) => <tr key={x.id}><th scope="row" style={{ paddingLeft: 12 }}>{x.name}</th>
                    {calibration ? <>{s.workers.map((w) => <Td key={w} c={gateCell(run, x, w)} />)}{beyond}</> : <><Td c={nowCell(run, x)} full /><Td c={forecastCell(run, x)} full /></>}</tr>)}</tbody>
            </table>
            <p className="note">{calibration ? 'Not needed: the page reaches the goal without Floodgate. No safe rate: the page failed even at the slowest rate tested. Auto test does not fill these boxes. To test one, select its page, then Test with Floodgate.'
                : 'Current settings: measured in this run. Forecast: what to expect if you add Floodgate to a page that fails, based on its baseline, the PHP workers and the speed the server reached in this run. Not needed: the page reaches the goal without Floodgate.'}</p>
        </section>

        <section>
            <h2 className="big">{p.path ? `${p.name} (${p.path})` : p.name}</h2>
            <div className="costs">
                <div><strong>{p.result && p.result.baseline ? baseText(p.result.baseline) : 'Not tested'}</strong>Baseline, one visitor</div>
                {['Processor', 'Database', 'Redis', 'Other waiting', 'Memory per worker'].map((label, i) => <div key={label}><strong className={cost ? '' : 'none'}>{cost ? `${num(Math.round(cost[i]))} ${i === 4 ? 'MB' : 'ms'}` : p.result && p.result.baseline ? 'Not reported' : 'Not tested'}</strong>{label}</div>)}
            </div>
            {p.result && p.result.status !== 'tested' && <p style={{ margin: '0 0 16px' }}>{p.result.note}</p>}
            {p.result && p.result.limits && <p style={{ margin: '0 0 16px' }}>Limits: 95% within {secs(p.result.limits[0])}, all within {secs(p.result.limits[1])}. Set {!source || source.id === run.id ? 'by this run' : `from the ${timeOf(source)} run`}, when the baseline was {baseText(p.result.limits_from)}.
                {p.gated && !calibration && ` ${p.admits ? `Floodgate admits ${num(p.admits)} per minute, as entered.` : 'The Floodgate admit rate was not entered.'} ${w0 ? `The estimate for this page is about ${rough(estimate(run, p, w0))}, calculated, not tested.` : ''}`}</p>}
            {calibration && <>
                <h2 style={{ marginBottom: 4 }}>By number of workers</h2>
                <table className="t d">
                    <thead><tr><th scope="col" style={{ width: '12%' }}>PHP workers</th><th scope="col" style={{ width: '25%' }}>Largest surge without Floodgate</th><th scope="col" style={{ width: '20%' }}>{num(s.goal)} visitors without Floodgate</th><th scope="col" style={{ width: '26%' }}>{num(s.goal)} visitors with Floodgate</th><th scope="col" style={{ width: '17%' }}><br /></th></tr></thead>
                    <tbody>{s.workers.map((w) => { const at = p.by[w], g = gateCell(run, p, w), c = cell(run, p, w, num); return <tr key={w}><th scope="row">{w}</th>
                        <td>{!at || at.open ? c.text : `${at.most ? num(at.most) : `Under ${num(s.sizes[0])}`}${at.assumed ? ', assumed' : ''}${at.failed ? `; failed at ${num(at.failed.visitors)}` : ''}`}</td>
                        <td>{!at || at.open ? c.text : at.most === s.goal ? '✓ Passed' : at.failed.visitors === s.goal ? '✕ Failed' : '✕ Failed at a smaller surge'}</td>
                        <td>{g.rate ? `${g.part ? 'Rate tested; finish calculated: ' : g.tested ? '✓ Passed in ' : 'Calculated: '}${g.text}, at ${num(g.rate)} per minute` : g.text}</td>
                        <td>{g.guess && run.state !== 'running' && <button type="button" disabled={busy || s.goal < 60} onClick={() => testGate(w)} aria-label={`Test ${p.name} with Floodgate at ${w} workers`}>{running && live.gate && live.page_id === p.id && live.workers === w ? 'Testing…' : 'Test with Floodgate'}</button>}</td></tr>; })}</tbody>
                </table>
            </>}
            {tried.length > 0 && <>
                <div className="row" style={{ margin: '20px 0 6px', gap: '8px 12px' }}><h2>Every surge tested{calibration ? ' with' : `${w0 ? ` with ${num(w0)} workers` : ''}${p.gated ? ', behind Floodgate' : ''}`}</h2>
                    {calibration && <><Segments label="Number of PHP workers" value={chosen} pick={setPicked} options={tried.map((n) => [n, n])} /><strong>workers</strong></>}</div>
                <table className="t d">
                    <thead><tr><th scope="col" style={{ width: '16%' }}>Visitors in {num(s.seconds)} seconds</th><th scope="col" style={{ width: '12%' }}>Result</th><th scope="col" style={{ width: '20%' }}>Errors</th><th scope="col" style={{ width: '18%' }}>95% of responses within</th><th scope="col" style={{ width: '18%' }}>All responses within</th><th scope="col" style={{ width: '16%' }}>Waited in Floodgate</th></tr></thead>
                    <tbody>{p.surges.filter((x) => x.workers === chosen).map((x) => <tr key={x.visitors} className={x.ok ? 'p' : 'f'}><th scope="row">{num(x.visitors)}</th><td>{x.ok ? '✓ Passed' : '✕ Failed'}</td><td>{errorText(x)}</td>
                        <td>{over(x.p95, p.result.limits[0])}</td><td>{over(x.longest, p.result.limits[1])}</td><td>{p.gated ? `${num(x.waited)} visitors` : 'None seen'}</td></tr>)}</tbody>
                </table>
            </>}
        </section>
    </div>;
}

function Progressing({ live, stop }) {
    const at = live.point;
    return <div className="live" role="status"><span className="dot" aria-hidden="true" />
        <span>{live.gate ? 'Testing with Floodgate' : 'Auto test'}{live.page && `: ${live.page}`}{live.of > 1 && ` (page ${live.at} of ${live.of})`}{live.workers > 0 && `, ${num(live.workers)} ${live.workers === 1 ? 'worker' : 'workers'}`}{live.visitors > 0 && `, ${num(live.visitors)} ${live.visitors === 1 ? 'visitor' : 'visitors'}`}
            {at && `. ${num(at.in)} served, ${num(at.waiting)} in queue, ${num(at.loading)} loading, ${num(at.failed)} failed`}.</span>
        <button type="button" onClick={stop}>Stop test</button></div>;
}

function Progress({ site }) {
    const calibration = site.kind === 'calibration', names = calibration ? ['Workers needed', 'Baseline'] : ['Visitors handled', 'With Floodgate', 'Baseline'];
    const [every, setEvery] = useState(false), [kind, setKind] = useState(names[0]);
    const pages = site.pages.filter((p) => !p.removed), runs = site.runs.filter((r) => r.state !== 'running'), listed = runs.filter((r) => every || r.comment), snapshots = runs.filter((r) => r.comment).length;
    const read = (run, page) => {
        const x = pageIn(run, page), last = run.settings.workers[run.settings.workers.length - 1];
        if (kind === 'Baseline') return x.result && x.result.baseline ? { cls: 'na', text: baseText(x.result.baseline) } : null;
        if (!x.settled) return null;
        if (kind === 'With Floodgate') return x.gated ? nowCell(run, x) : forecastCell(run, x);
        if (kind === 'Visitors handled') return { ...cell(run, x, run.settings.workers[0], num), gated: x.gated };
        const need = run.settings.workers.find((w) => x.by[w] && x.by[w].most === run.settings.goal);
        return need ? { cls: 'ok', text: `✓ ${need}` } : { cls: 'v4', text: `Fails at ${last}` };
    };
    const about = { 'Visitors handled': 'Each box is the most visitors that passed, with the site as it was.', 'With Floodgate': 'Each box is the time until all visitors are served. Dashed boxes are calculated, not tested.', 'Workers needed': 'Each box is the fewest PHP workers that passed the goal without Floodgate.', Baseline: 'Each box is the response time for a single visitor.' }[kind];
    return <Fold id="progress" big title="Progress" closed={`${snapshots} ${snapshots === 1 ? 'snapshot' : 'snapshots'}`}>
        <div className="row" style={{ margin: '8px 0 14px', gap: 12 }}>
            <Segments label="Runs to list" value={every} pick={setEvery} options={[[false, 'Snapshots'], [true, 'All runs']]} />
            <Segments label="Measurement to compare" style={{ marginLeft: 'auto' }} value={kind} pick={setKind} options={names.map((n) => [n, n])} />
        </div>
        {listed.length ? <table className="t">
            <thead><tr><th scope="col" style={{ width: '32%' }}>Newest first</th>{pages.map((p) => <th key={p.id} scope="col">{p.name}</th>)}</tr></thead>
            <tbody>{listed.map((r, i) => {
                const older = listed.slice(i + 1), base = older.find((o) => o.state === 'done' && !difference(r, o)), w = r.settings.workers;
                return <tr key={r.id}><th scope="row" style={{ padding: '6px 10px 6px 0' }}>{r.comment || 'No comment'}
                    <span className="sub">{timeOf(r)}, {calibration ? `1 to ${w[w.length - 1]} workers` : w[0] ? `${num(w[0])} workers` : 'workers not entered'}, {shapeName(r.settings.pattern)}{r.state !== 'done' && ', stopped early'}{base && `. Compared with ${timeOf(base)}`}</span>
                    {!base && older.length > 0 && <span className="sub warn">Not compared: the older run {difference(r, older[0]) ? `used ${difference(r, older[0])}` : 'was stopped early'}</span>}</th>
                    {pages.map((p) => { const now = read(r, p); if (!now) return <td key={p.id} className="na">Not tested</td>;
                        const then = base && read(base, p), old = then && then.text !== now.text ? `was ${then.text.replace('✓ ', '')}${then.guess ? ', calculated' : ''}` : '';
                        return <td key={p.id} className={now.cls}>{now.text}<span className="was">{now.gated ? (then && !then.gated ? `Floodgate added${old && `; ${old}`}` : 'With Floodgate') : old}</span></td>; })}</tr>;
            })}</tbody>
        </table> : <p>{runs.length ? 'No snapshots yet. Add a comment to a run to save it as a snapshot, or select All runs.' : 'No finished runs yet.'}</p>}
        <p className="note" style={{ marginBottom: 10 }}>{about} Every run is kept. A snapshot is a run with a comment. Each run is compared with the last finished run in this list that had the same goal, arrival pattern and pass limits.</p>
    </Fold>;
}

/** (ai) The parts of /state that this page needs. */
function liveOf(state) {
    const live = state.running && state.live;
    if (!live || live.state !== 'running') return state.running ? { other: true } : null;
    const timeline = (live.timelines || {})[live.current] || [];
    return { ...(live.report || { other: true }), gate: live.command === 'report-gate', point: timeline[timeline.length - 1] };
}

function App() {
    const [sites, setSites] = useState(null), [siteId, setSiteId] = useState(Number(recall('site-id', 0))), [pattern, setPattern] = useState(recall('pattern', 'rush'));
    const [runOf, setRunOf] = useState({}), [live, setLive] = useState(null), [problem, setProblem] = useState(''), [adding, setAdding] = useState(false), [confirming, setConfirming] = useState(false);
    const waiting = useRef({}), saving = useRef(Promise.resolve());

    /** Send what was typed. */
    const flush = useCallback(() => {
        const changes = waiting.current;
        waiting.current = {};
        for (const [path, values] of Object.entries(changes)) saving.current = saving.current.catch(() => {}).then(() => api('PATCH', path, values));
        return saving.current;
    }, []);
    const reload = useCallback(async () => {
        await flush().catch((e) => setProblem(e.message));
        const fresh = await api('GET', '/report');
        if (!Object.keys(waiting.current).length) setSites(fresh); // (ai) not over something typed in the meantime
    }, [flush]);
    const change = (table, id, values) => {
        setProblem('');
        setSites((all) => all.map((site) => (table === 'pages' ? { ...site, pages: site.pages.map((p) => (p.id === id ? { ...p, ...values } : p)) }
            : site.id !== id ? site : values.start_run_id ? { ...site, ...values } : { ...site, settings: { ...site.settings, ...values } })));
        const path = `/${table}/${id}`;
        waiting.current[path] = { ...waiting.current[path], ...values };
        clearTimeout(change.timer);
        change.timer = setTimeout(() => flush().catch((e) => setProblem(e.message)), 500);
    };

    useEffect(() => {
        let timer, was, over = false; // (ai) was: undefined until the first answer, so the page always loads once
        const poll = async () => {
            let wait = 4000;
            try {
                const next = liveOf(await api('GET', '/state'));
                const key = next && [next.run, next.page_id, next.workers, next.visitors, next.gate].join();
                if (over) return;
                setLive(next);
                if (next) wait = 1000;
                if (key !== was) { was = key; await reload(); }
            } catch (e) { setProblem(e.message); }
            if (!over) timer = setTimeout(poll, wait);
        };
        poll();
        return () => { over = true; clearTimeout(timer); };
    }, [reload]);

    if (!sites) return <p>{problem || 'Loading…'}</p>;
    const site = sites.find((s) => s.id === siteId) || sites[0];
    const run = site.runs.find((r) => r.id === runOf[site.id]) || site.runs[0];
    const pickSite = (id) => { setSiteId(id); remember('site-id', id); setConfirming(false); setProblem(''); };
    const start = async (confirmed) => {
        setProblem('');
        setConfirming(false);
        try {
            await flush();
            setLive({ other: true }); // (ai) so a second click can't start another
            const { id } = await api('POST', `/sites/${site.id}/run`, { pattern, confirmed });
            setRunOf((all) => ({ ...all, [site.id]: id }));
            setLive({ run: id, site: site.id });
        } catch (e) { setLive(null); setProblem(e.message); }
        await reload().catch((e) => setProblem(e.message));
    };
    const stop = () => api('POST', '/stop', {}).catch((e) => setProblem(e.message));
    const elsewhere = live && (live.other || live.site !== site.id || !run || live.run !== run.id);
    const startId = site.start_run_id;

    return <>
        <Arrivals pattern={pattern} pick={(id) => { setPattern(id); remember('pattern', id); }} />
        <div className="row" style={{ marginTop: 4, gap: '8px 12px' }}>
            <Segments label="Site to show" value={site.id} pick={pickSite} options={sites.map((s) => [s.id, s.name])} />
            {!adding && <button type="button" onClick={() => setAdding(true)}>Add a target site</button>}
        </div>
        {adding && <AddSite cancel={() => setAdding(false)} fail={setProblem} done={async (id) => { setAdding(false); await reload(); pickSite(id); }} />}
        {problem && <p className="problem" role="alert">{problem}</p>}
        {elsewhere && <Progressing live={live} stop={stop} />}
        <div className="site" key={site.id}>
            <h2 className="big">{site.name}</h2>
            <Settings site={site} change={change} start={start} busy={!!live} reload={reload} fail={setProblem} confirming={confirming} setConfirming={setConfirming} startRun={site.runs.find((r) => r.id === startId)} />
            {run ? <RunCard site={site} run={run} runs={site.runs} pickRun={(id) => setRunOf({ ...runOf, [site.id]: id })} live={live} busy={!!live} pattern={pattern} startId={startId} reload={reload} fail={setProblem} change={change} stop={stop} />
                : <div className="group run"><h2 className="mid">No runs yet</h2><p style={{ margin: 0 }}>{site.kind === 'target' ? 'Enter the text that proves each page loaded, and the number of PHP workers if you know it. Then select Auto test all pages.' : 'Select Auto test all pages to start.'}</p></div>}
            <Progress site={site} />
        </div>
    </>;
}

createRoot(document.getElementById('app')).render(<App />);
