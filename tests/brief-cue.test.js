// CEO brief + meeting cues, end to end: boots server.js against a mock Mycroft
// and a mock OpenRouter, then drives the glasses and console routes.
// Run: node tests/brief-cue.test.js
const http = require('http');
const assert = require('assert');
const path = require('path');
const { spawn } = require('child_process');

const repo = path.join(__dirname, '..');
const TRANSCRIPT_MARK = 'zebra-kickoff-7731'; // unique words that must never leave the relay
const CEO_KEY = 'k-ceo-0123456789abcdefghij';
const CFO_KEY = 'k-cfo-0123456789abcdefghij';
const OPS_KEY = 'ops-key-0123456789abcd';

// ── mock Mycroft ──
const mycroftCalls = [];
const mycroft = http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => (b += c));
  req.on('end', () => {
    const msg = JSON.parse(b || '{}').message || '';
    mycroftCalls.push(msg);
    let text = 'OK.';
    if (/Metric \| yesterday \| last week/.test(msg)) {
      text = 'Trips | 412k | 400k\nCustomer complaints | 312 | 264\nSafety incidents | 0 | 1\nRevenue | n/a | n/a';
    } else if (/Quick lookup/.test(msg)) {
      text = /Careem/i.test(msg) ? 'NO_DATA' : 'Bolt trips in October were 412,000, up 6% on September.';
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'success', text }));
  });
});

// ── mock OpenRouter ──
const llmCalls = [];
const reply = (content, citations = []) => ({
  choices: [{ message: { content, annotations: citations.map((c) => ({ type: 'url_citation', url_citation: c })) } }],
});
// Sample news is dated today (Dubai): the brief keeps only the last 48 hours.
const RECENT = new Date(Date.now() + 4 * 3600e3).toISOString().slice(0, 10);
const openrouter = http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => (b += c));
  req.on('end', () => {
    const body = JSON.parse(b || '{}');
    const user = (body.messages || []).map((m) => m.content).join('\n');
    llmCalls.push({ web: !!(body.plugins && body.plugins.length), user });
    let out;
    if (/Find news from the last 48 hours/.test(user)) {
      out = reply(JSON.stringify([
        { title: 'RTA sets new airport taxi tariff from 1 December', why: 'Airport fares change for 1,180 cabs', url: 'https://www.rta.ae/news/tariff', date: RECENT },
        { title: 'Blog says taxis are changing', why: 'unofficial', url: 'https://example.com/post', date: RECENT },
        { title: 'Uber cuts fares 40% in Dubai', why: 'INVENTED number', url: 'https://www.gulfnews.com/uber', date: RECENT },
      ]), [
        { url: 'https://www.rta.ae/news/tariff', title: 'New airport taxi tariff', content: 'RTA announced a new airport taxi tariff from 1 December covering 1,180 cabs.' },
        { url: 'https://example.com/post', title: 'Blog', content: 'taxis are changing' },
        { url: 'https://www.gulfnews.com/uber', title: 'Uber in Dubai', content: 'Uber adjusted some fares in Dubai.' },
      ]);
    } else if (/LAST 2 MINUTES/.test(user)) {
      out = /EBITDA/.test(user)
        ? reply(JSON.stringify({ cue_worthy: true, topic: 'DTC EBITDA', internal_question: 'What was DTC EBITDA last quarter?', web_keywords: 'DTC EBITDA' }))
        : /Careem/.test(user)
        ? reply(JSON.stringify({ cue_worthy: true, topic: 'Careem launch', internal_question: 'Careem data?', web_keywords: 'Careem Dubai launch' }))
        : reply(JSON.stringify({ cue_worthy: true, topic: 'Bolt volumes', internal_question: 'How many Bolt trips in October?', web_keywords: 'Bolt Dubai' }));
    } else if (/Recent news or official information/.test(user)) {
      out = reply('Careem launched bikes on 20 November.', [
        { url: 'https://www.gulfnews.com/careem', title: 'Careem launch', content: 'Careem launched a new service in Dubai on 20 November.' },
      ]);
    } else if (/Write the single most useful fact/.test(user)) {
      out = reply(JSON.stringify({ cue: /EBITDA/.test(user) ? 'Q3 EBITDA AED 166.5m, up 10.0% YoY' : /Careem/.test(user) ? 'Careem launched a new service in Dubai on 20 November' : 'Bolt trips Oct: 412,000, +6% vs Sep' }));
    } else if (/STATEMENT:/.test(user)) {
      out = reply(JSON.stringify(/INVENTED/.test(user) ? { supported: false, unsupported: ['x'] } : { supported: true, unsupported: [] }));
    } else {
      out = reply('{}');
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(out));
  });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  // Unit checks first (no server needed).
  const g = require('../grounding');
  const brief = require('../brief');
  assert.deepEqual(g.numbersIn('Bolt 412,000 trips, +6.0%'), ['412000', '6']);
  assert.deepEqual(g.unsupportedNumbers('Trips 412,000 up 9%', 'trips were 412000, up 6%'), ['9']);
  assert.ok(g.isAllowed('https://www.rta.ae/x') && g.isAllowed('https://news.gulfnews.com/a') && !g.isAllowed('https://rta.ae.evil.com/'));
  const rows = brief._t.parseKpiLines('Metric | yesterday | last week\n1. Trips | 412k | 400k\nRevenue | n/a | n/a');
  assert.equal(rows.length, 1); assert.equal(rows[0].now, 412000);
  assert.equal(brief._t.addMin('23:50', 30), '00:20');
  const hl = brief._t.parseHighlights('Here are the points:\n1. Trips 412k yesterday\n- **Complaints up to 312**\nok\n4. Fourth line\n5. Fifth');
  assert.deepEqual(hl, ['Trips 412k yesterday', 'Complaints up to 312', 'Fourth line']);
  assert.deepEqual(brief._t.parseHighlights('NO_DATA'), []);
  const vol = brief._t.parseVolumes('Here you go:\n- **TAXI**: trips=50, revenue=AED 18,619.00\nBOLT trips=1,175 revenue=159,502.50');
  assert.deepEqual(vol, { taxi: { trips: 50, revenue: 18619 }, bolt: { trips: 1175, revenue: 159502.5 } });
  assert.equal(brief._t.parseVolumes('TAXI trips=50 revenue=18619'), null); // Bolt missing: nothing, never a slice
  assert.equal(brief._t.parseVolumes('NO_DATA'), null);
  const vi = brief._t.volumeItems(vol, '06:30');
  assert.equal(vi[0].title, 'Bolt trips yesterday: 1,175'); // Bolt only (2026-12-01)
  assert.equal(vi[1].title, 'Bolt revenue yesterday: AED 159,502.50');
  assert.ok(!/drivers|1,225/.test(vi.map((i) => i.title + i.detail).join(' ')));
  assert.ok(brief._t.TOTALS_RE.test('Total trips were 57.') && brief._t.TOTALS_RE.test('Revenue AED 9,152.50'));
  assert.ok(!brief._t.TOTALS_RE.test('Complaints 312, mostly airport rank waits') && !brief._t.TOTALS_RE.test('One minor collision in Deira'));
  // A later, lower reading for the same day is kept out (2026-11-30: drivers 50 → 13).
  brief._t.reset();
  assert.equal(brief._t.guardVolumes(vol, '2026-11-30', '08:37').kept.length, 0);
  const low = { taxi: { trips: 13, revenue: 962 }, bolt: { trips: 1175, revenue: 159502.5 } };
  const g2 = brief._t.guardVolumes(low, '2026-11-30', '09:00');
  assert.equal(g2.v.taxi.trips, 50); assert.equal(g2.v.bolt.trips, 1175);
  assert.deepEqual(g2.kept.map((k) => k.ch), ['taxi']);
  const vk = brief._t.volumeItems(g2.v, '09:00', g2.kept);
  assert.equal(vk[0].title, 'Bolt trips yesterday: 1,175');
  assert.ok(!/kept/.test(vk[0].detail)); // a taxi-only drop is not shown
  const lowBolt = { taxi: { trips: 55, revenue: 20000 }, bolt: { trips: 300, revenue: 40000 } };
  const g3 = brief._t.guardVolumes(lowBolt, '2026-11-30', '10:00');
  const vb = brief._t.volumeItems(g3.v, '10:00', g3.kept);
  assert.equal(vb[0].title, 'Bolt trips yesterday: 1,175');
  assert.match(vb[0].detail, /Kept the 09:00 figure; Mycroft's 10:00 figure \(300 trips, AED 40,000\.00\) was lower/);
  const up = { taxi: { trips: 55, revenue: 20000 }, bolt: { trips: 1180, revenue: 160000 } };
  assert.equal(brief._t.guardVolumes(up, '2026-11-30', '12:00').v.taxi.trips, 55); // growth is taken
  assert.equal(brief._t.guardVolumes(low, '2026-12-01', '06:30').v.taxi.trips, 13); // a new day starts afresh
  brief._t.reset();
  // Bare "label: number" highlights are dropped unless they carry context.
  assert.ok(brief._t.isJunkHighlight('Insafe Hands distance: 35.63 km'));
  assert.ok(brief._t.isJunkHighlight('Fleet utilisation: 82%'));
  assert.ok(!brief._t.isJunkHighlight('Fleet utilisation: 82%, down from 88% last week'));
  assert.ok(!brief._t.isJunkHighlight('Complaints 312, mostly airport rank waits'));
  assert.ok(!brief._t.isJunkHighlight('One minor collision in Deira, no injuries'));
  console.log('PASS unit: numbers, allow-list, KPI parsing, Mycroft highlights, Bolt-only volumes, volume guard, junk highlights');
  const kb = require('../kb');
  assert.match(kb.match('What was revenue?')[0].text, /^Q3 2026 revenue: AED 735\.5m/);
  assert.match(kb.match('Q1 revenue')[0].text, /AED 551\.1m/);
  assert.match(kb.match('H1 profit')[0].text, /H1 2026: AED 61\.1m/);
  assert.match(kb.match('dividend')[0].text, /302\.7m/); // only in Q1: falls back to the newest period that has it
  assert.deepEqual(kb.match('trips yesterday'), []); // live → Mycroft
  assert.ok(kb.isCompanyTopic('DTC EBITDA last quarter') && !kb.isCompanyTopic('How many Bolt trips in October?'));
  assert.match(kb.newResultsItem('2026-11-10').title, /^DTC Q3 2026 results: revenue AED 735\.5m/);
  assert.equal(kb.newResultsItem('2026-11-12'), null);
  assert.ok(!('notChecked' in kb.forGlasses()) && kb.forGlasses().periods[0].id === 'Q3-2026');
  console.log('PASS unit: DTC results knowledge base');

  await new Promise((r) => mycroft.listen(0, r));
  await new Promise((r) => openrouter.listen(0, r));
  const PORT = 4988;
  const env = Object.assign({}, process.env, {
    PORT: String(PORT),
    MYCROFT_TEXT_INPUT_URL: `http://127.0.0.1:${mycroft.address().port}/api/text_input`,
    MYCROFT_PROXY_URL: '',
    MYCROFT_WEARERS: 'ceo,cfo',
    MYCROFT_TOKEN_CEO: 'mcg_ceo', MYCROFT_RELAY_KEY_CEO: CEO_KEY,
    MYCROFT_TOKEN_CFO: 'mcg_cfo', MYCROFT_RELAY_KEY_CFO: CFO_KEY,
    MYCROFT_LOG_KEY: 'log-key-0123456789',
    OPS_CONSOLE_KEY: OPS_KEY,
    OPENROUTER_API_KEY: 'sk-or-test', OPENROUTER_BASE_URL: `http://127.0.0.1:${openrouter.address().port}`,
    NEWS_REFRESH_MS: '999999999', BRIEF_BOOT_DELAY_MS: '999999999',
    BRIEF_REVIEW_MIN: '30', BRIEF_KPIS: 'Trips,Customer complaints,Safety incidents,Revenue',
    CUE_INTERVAL_MS: '5000', CUE_MYCROFT_GAP_MS: '0', CUE_MODE: 'assisted',
  });
  const srv = spawn(process.execPath, ['server.js'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; srv.stdout.on('data', (d) => (out += d)); srv.stderr.on('data', (d) => (out += d));
  for (let i = 0; i < 50; i++) { try { await fetch(`http://127.0.0.1:${PORT}/api/users`); break; } catch { await sleep(200); } }

  const base = `http://127.0.0.1:${PORT}`;
  const call = (method, p, body, headers = {}) => fetch(base + p, {
    method, headers: Object.assign({ 'Content-Type': 'application/json' }, headers), body: body ? JSON.stringify(body) : undefined,
  });
  const ops = { 'X-Ops-Key': OPS_KEY };
  let pass = 1;
  const ok = async (n, f) => { await f(); pass++; console.log('PASS', n); };

  try {
    await ok('console refuses a missing or wrong key', async () => {
      assert.equal((await call('GET', '/api/ops/brief')).status, 403);
      assert.equal((await call('GET', '/api/ops/brief', null, { 'X-Ops-Key': 'wrong-wrong-wrong-wrong' })).status, 403);
    });
    await ok('glasses get no brief before one is published', async () => {
      assert.equal((await call('GET', '/api/mycroft/brief')).status, 401);
      const j = await (await call('GET', '/api/mycroft/brief', null, { 'X-Wearer-Key': CEO_KEY })).json();
      assert.equal(j.status, 'none');
    });
    let draft;
    await ok('decision added before the build lands at the top', async () => {
      assert.equal((await call('POST', '/api/ops/brief', { action: 'decision', title: 'Approve airport fleet top-up' }, ops)).status, 200);
      draft = (await (await call('POST', '/api/ops/brief/rebuild', {}, ops)).json()).draft;
      assert.ok(draft, out.slice(-800));
      assert.match(draft.items[0].title, /^Decide today: Approve airport fleet top-up/);
    });
    await ok('brief rules: off-target KPI is critical, small change goes to "more", n/a is never invented', async () => {
      const titles = draft.items.map((i) => i.title).join(' | ');
      assert.match(titles, /Customer complaints \+18% vs last wk \(312\)/);
      assert.ok(!/Trips/.test(titles), 'trips +3% must not be critical');
      assert.ok(draft.more.some((i) => /^Trips 412k \(\+3% vs last wk\)/.test(i.title)));
      assert.ok(![...draft.items, ...draft.more].some((i) => /Revenue/.test(i.title)), 'n/a revenue must be left out');
      assert.deepEqual(draft.errors, []);
    });
    await ok('outside news only with an allow-listed citation and matching numbers', async () => {
      const ext = draft.items.filter((i) => i.kind === 'external');
      assert.equal(ext.length, 1, JSON.stringify(ext));
      assert.match(ext[0].title, /RTA sets new airport taxi tariff/);
      assert.match(ext[0].source, /^rta\.ae/);
    });
    await ok('approve publishes "reviewed"; glasses see items without internals', async () => {
      const item = draft.items.find((i) => i.kind === 'kpi');
      await call('POST', '/api/ops/brief', { action: 'edit', id: item.id, detail: 'Mostly airport rank waits.' }, ops);
      assert.equal((await call('POST', '/api/ops/brief', { action: 'approve' }, ops)).status, 200);
      const j = await (await call('GET', '/api/mycroft/brief', null, { 'X-Wearer-Key': CEO_KEY })).json();
      assert.equal(j.status, 'reviewed');
      assert.ok(j.items.some((i) => i.detail === 'Mostly airport rank waits.'));
      assert.ok(!('url' in j.items[0]) && !('kind' in j.items[0]));
    });

    // ── cues ──
    const seg = (key, text) => call('POST', '/api/mycroft/cue/segment', { text }, { 'X-Wearer-Key': key });
    await ok('cue from DTC data waits for approval (assisted mode)', async () => {
      await seg(CEO_KEY, `Okay so for the ${TRANSCRIPT_MARK}, how did the Bolt partnership do on volumes in October? We need the number.`);
      let cues = [];
      for (let i = 0; i < 30 && !cues.length; i++) { await sleep(200); cues = (await (await call('GET', '/api/ops/cues', null, ops)).json()).cues; }
      assert.equal(cues.length, 1, out.slice(-800));
      assert.equal(cues[0].status, 'pending'); assert.equal(cues[0].tag, 'DTC');
      assert.equal(cues[0].text, 'Bolt trips Oct: 412,000, +6% vs Sep');
      const n = await (await call('GET', '/api/mycroft/cue/next', null, { 'X-Wearer-Key': CEO_KEY })).json();
      assert.equal(n.cue, null, 'unapproved cue must not reach the glasses');
      assert.ok(!llmCalls.some((c) => c.web && c.user.includes('Bolt partnership')), 'internal hit must not trigger a web search');
    });
    await ok('approved cue is delivered once; an edit with a new number is refused', async () => {
      const [c] = (await (await call('GET', '/api/ops/cues', null, ops)).json()).cues;
      const bad = await call('POST', '/api/ops/cues', { id: c.id, action: 'approve', text: 'Bolt trips Oct: 500,000' }, ops);
      assert.equal(bad.status, 400);
      assert.equal((await call('POST', '/api/ops/cues', { id: c.id, action: 'approve' }, ops)).status, 200);
      const n1 = await (await call('GET', '/api/mycroft/cue/next', null, { 'X-Wearer-Key': CEO_KEY })).json();
      assert.equal(n1.cue.text, 'Bolt trips Oct: 412,000, +6% vs Sep'); assert.equal(n1.cue.tag, 'DTC');
      const n2 = await (await call('GET', '/api/mycroft/cue/next', null, { 'X-Wearer-Key': CEO_KEY })).json();
      assert.equal(n2.cue, null);
      const cfo = await (await call('GET', '/api/mycroft/cue/next', null, { 'X-Wearer-Key': CFO_KEY })).json();
      assert.equal(cfo.cue, null, 'cues are per wearer');
    });
    await ok('no DTC data → web search with keywords only (no transcript words)', async () => {
      await seg(CFO_KEY, `In the ${TRANSCRIPT_MARK} we heard Careem launched something new in Dubai last week, what was it exactly?`);
      let cues = [];
      for (let i = 0; i < 30; i++) {
        await sleep(200);
        cues = (await (await call('GET', '/api/ops/cues', null, ops)).json()).cues.filter((c) => c.wearer === 'cfo');
        if (cues.length) break;
      }
      assert.equal(cues.length, 1, out.slice(-800));
      assert.match(cues[0].tag, /^EXT · gulfnews\.com/);
      const web = llmCalls.filter((c) => c.web && /Recent news or official information/.test(c.user));
      assert.equal(web.length, 1);
      assert.ok(!web[0].user.includes(TRANSCRIPT_MARK) && !/what was it exactly/.test(web[0].user), 'transcript leaked to web search');
    });
    await ok('logs and the console never hold transcript text', async () => {
      const log = JSON.stringify(await (await call('GET', '/api/mycroft/log', null, { 'X-Log-Key': 'log-key-0123456789' })).json());
      assert.ok(!log.includes(TRANSCRIPT_MARK) && !log.includes('Bolt partnership'));
      const con = JSON.stringify(await (await call('GET', '/api/ops/cues', null, ops)).json());
      assert.ok(!con.includes(TRANSCRIPT_MARK));
      assert.ok(!out.includes(TRANSCRIPT_MARK), 'server stdout leaked transcript');
    });
    await ok('company-level topic is answered from DTC results, not Mycroft', async () => {
      await sleep(5200); // this wearer's last analysis was < CUE_INTERVAL_MS ago
      await seg(CFO_KEY, 'Before the board pack goes out, what did EBITDA do last quarter? I want the published number.');
      let c = null;
      for (let i = 0; i < 30 && !c; i++) { await sleep(200); c = (await (await call('GET', '/api/ops/cues', null, ops)).json()).cues.find((x) => x.origin === 'kb'); }
      if (!c) console.log('CUES', JSON.stringify((await (await call('GET', '/api/ops/cues', null, ops)).json()).cues), 'LOG', out.slice(-1200));
      assert.ok(c, 'no kb cue');
      assert.equal(c.tag, 'DTC report');
      assert.equal(c.text, 'Q3 EBITDA AED 166.5m, up 10.0% YoY');
    });
    await ok('/api/kb serves checked results to a wearer only', async () => {
      assert.equal((await call('GET', '/api/kb', null, {})).status, 401);
      const j = await (await call('GET', '/api/kb', null, { 'X-Wearer-Key': CEO_KEY })).json();
      assert.deepEqual(j.periods.map((p) => p.id), ['Q3-2026', 'Q2-2026', 'Q1-2026']);
      assert.ok(!('notChecked' in j) && !JSON.stringify(j).includes('2.6 million'));
    });
    await ok('stop clears the meeting session', async () => {
      assert.equal((await call('POST', '/api/mycroft/cue/stop', {}, { 'X-Wearer-Key': CFO_KEY })).status, 200);
    });
    console.log(`\nALL PASS (${pass})`);
  } catch (e) {
    console.error('FAIL', e.message);
    console.error(out.slice(-1500));
    process.exitCode = 1;
  } finally {
    srv.kill(); mycroft.close(); openrouter.close();
  }
})();
