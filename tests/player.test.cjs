const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const script = html.match(/<script>\s*([\s\S]*?)<\/script>/)[1];

// Run the actual app with controlled recommendation and YouTube readiness events.
// No account credentials, network calls, or browser storage are used.
function app({ signedIn = true, seed = {}, hour = 10 } = {}) {
  const element = () => {
    const classes = new Set();
    return {
      classList: {
        add: (...names) => names.forEach(n => classes.add(n)),
        remove: (...names) => names.forEach(n => classes.delete(n)),
        contains: n => classes.has(n),
        toggle(n, on = !classes.has(n)) { on ? classes.add(n) : classes.delete(n); },
      },
      style: {}, content: '2.4', textContent: '', hidden: false,
      setAttribute() {}, appendChild() {}, addEventListener() {},
      focus() {}, querySelector: () => element(),
      replaceWith(node) { elements.set(this.id, node); },
      prepend(node) { elements.set(node.id, node); },
    };
  };
  const elements = new Map();
  const get = id => {
    if (!elements.has(id)) { const node = element(); node.id = id; elements.set(id, node); }
    return elements.get(id);
  };
  const recommendations = [];
  const requests = [];
  const instances = [], cues = [], timers = new Map(); let nextTimer = 0;
  const data = new Map(signedIn ? [['syncToken', JSON.stringify('test-only')]] : []);
  for (const [key, value] of Object.entries(seed)) data.set(key, JSON.stringify(value));
  let options, loadedId, player, playCalls = 0, pauseCalls = 0;
  let position = 20, duration = 600, state = -1, interval;
  const seeks = [];
  const context = vm.createContext({
    // Control automatic morning/evening selection independently of the runner's clock.
    Date: class extends Date { getHours() { return hour; } },
    document: {
      body: element(), head: element(), getElementById: get, createElement: element,
      querySelector: get, querySelectorAll: () => [], addEventListener() {},
    },
    location: { hostname: 'localhost', pathname: '/', origin: 'http://localhost' }, navigator: {},
    matchMedia: () => ({ matches: true }),
    localStorage: { getItem: k => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) },
    addEventListener() {}, scrollTo() {}, AbortController, DOMException, URL,
    setTimeout(fn, ms) { const id = ++nextTimer; timers.set(id, { fn, ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
    setInterval(fn) { interval = fn; return 1; }, clearInterval() { interval = null; },
    fetch: (url, options) => {
      requests.push({ url, body: JSON.parse(options.body) });
      return new Promise((resolve, reject) => { recommendations.push(resolve); options.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError"))); });
    },
    YT: {
      PlayerState: { PLAYING: 1, PAUSED: 2, BUFFERING: 3, ENDED: 0, CUED: 5 },
      Player: function (_id, config) {
        options = config; loadedId = get('yt').src.match(/embed\/([^?]+)/)[1];
        instances.push(config);
        player = {
          cueVideoById(id) { loadedId = id; cues.push(id); },
          destroy() {},
          playVideo() { playCalls++; },
          pauseVideo() { pauseCalls++; },
          getCurrentTime: () => position, getDuration: () => duration, getPlayerState: () => state,
          seekTo: (at, allowSeekAhead) => seeks.push([at, allowSeekAhead]),
          stopVideo() { loadedId = undefined; }, mute() {}, unMute() {},
        };
        return player;
      },
    },
  });
  context.window = context;
  vm.runInContext(fs.readFileSync(path.join(root, 'videos.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(root, 'timeline.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(root, 'library.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(root, 'rotation.js'), 'utf8'), context);
  vm.runInContext(script, context);
  return {
    get, context,
    construct: () => context.onYouTubeIframeAPIReady(),
    ready: () => options.events.onReady({ target: player }),
    blockPlayback: () => options.events.onAutoplayBlocked({ target: player }),
    error: data => options.events.onError({ data }),
    monitoring: () => !!interval,
    loaded: () => loadedId,
    isReady: () => vm.runInContext('ready', context),
    nativeState: value => { state = value; },
    playCalls: () => playCalls,
    pauseCalls: () => pauseCalls,
    seeks,
    requests,
    instances, cues,
    async respond(body, status = 200) {
      recommendations.shift()({ok: status < 400, status, json: async () => body});
      await new Promise(resolve => setImmediate(resolve));
    },
    timeout(ms) {
      for (const [id, timer] of [...timers]) if (timer.ms === ms) { timers.delete(id); timer.fn(); }
    },
    stored: key => JSON.parse(data.get(key) || 'null'),
    local: () => vm.runInContext('localData()', context),
    position: at => { position = at; },
    duration: seconds => { duration = seconds; },
    state(value) { state = value; options.events.onStateChange({ data: value }); },
    tick() { interval?.(); },
    selected: () => get('applink').href?.split('v=')[1],
    async recommend(index = 0, empty = false) {
      const id = vm.runInContext(`VIDEOS[mode][${index}][0]`, context);
      recommendations.shift()({ ok: true, status: 200, json: async () => ({
        id: empty ? null : id, data: { days: {}, time: {}, shown: {}, liked: {}, blocked: {} },
      }) });
      await new Promise(resolve => setImmediate(resolve));
      return id;
    },
  };
}

test('API arriving before the recommendation never constructs an empty player', async () => {
  const a = app();
  a.construct();
  assert.equal(a.loaded(), undefined);
  assert.equal(a.instances.length, 0);
  const id = await a.recommend();
  assert.equal(a.selected(), id);
  a.ready();
  assert.equal(a.loaded(), id);
  assert.deepEqual(a.cues, []); // the initial video must not reload on ready
});

test('a mode change before player readiness cues the latest card, not the initial video', async () => {
  const a = app();
  const first = await a.recommend();
  a.construct();
  assert.equal(a.loaded(), first);
  a.get('mode').onclick();
  const latest = await a.recommend();
  assert.notEqual(latest, first);
  a.ready();
  assert.equal(a.loaded(), latest);
});

test('a recommendation arriving after API availability constructs the selected video; next reuses it', async () => {
  const a = app();
  a.construct();
  const id = await a.recommend();
  a.ready();
  assert.equal(a.loaded(), id);
  const pending = a.get('next').onclick();
  const nextId = await a.recommend(1);
  await pending;
  assert.equal(a.loaded(), nextId);
  assert.equal(a.instances.length, 1);
});

test('an exhausted queue stays hidden when the player becomes ready', async () => {
  const a = app();
  a.construct();
  await a.recommend(0, true);
  assert.equal(a.instances.length, 0);
  assert.equal(a.loaded(), undefined);
  assert.equal(a.get('card').hidden, true);
});

test('guest startup retains the selected video when the player becomes ready', () => {
  const a = app({ signedIn: false });
  a.construct(); a.ready();
  assert.equal(a.loaded(), a.selected());
  assert.ok(a.loaded());
});

test('native player is mounted before the API, with no loading overlay or click blocker', () => {
  const a = app({ signedIn: false });
  assert.match(a.get('yt').src, new RegExp('/embed/' + a.selected()));
  assert.equal(a.instances.length, 0);
  assert.equal(a.get('poster').hidden, true);
  assert.equal(html.includes('Loading player…'), false);
  assert.equal(a.get('poster').onclick, undefined);
  const frame = a.get('yt');
  a.construct(); a.ready();
  assert.equal(a.get('yt'), frame);
  assert.deepEqual(a.cues, []);
});

test('an exhausted queue hides the native player card', async () => {
  const a = app();
  a.construct();
  await a.recommend(0, true);
  assert.equal(a.get('card').hidden, true);
  assert.equal(a.get('poster').hidden, true);
});

test('blocked scripted playback reveals the native player and removes tap shields', () => {
  const a = app({ signedIn: false });
  a.construct(); a.ready();
  a.get('card').classList.add('playing', 'endzone', 'big');
  a.get('paused').classList.add('show');
  a.blockPlayback();
  assert.equal(a.get('poster').classList.contains('hidden'), true);
  assert.equal(a.get('paused').classList.contains('show'), false);
  for (const name of ['playing', 'endzone', 'big']) {
    assert.equal(a.get('card').classList.contains(name), false);
  }
  assert.equal(a.get('toast').textContent, "Tap YouTube's play button to start.");
});

function playingApp() {
  const a = app({ signedIn: false });
  a.construct(); a.ready(); a.state(1); a.tick();
  return a;
}

test('side taps seek ten seconds, accumulate rapid taps, and clamp to the video bounds', () => {
  const a = playingApp();
  a.get('seek-ahead').onclick();
  a.get('seek-ahead').onclick();
  assert.deepEqual(a.seeks, [[30, true], [40, true]]);
  a.get('seek-back').onclick();
  assert.equal(a.seeks.at(-1)[0], 30);
  a.get('timeline').value = 3; a.get('timeline').oninput();
  a.get('seek-back').onclick();
  assert.equal(a.seeks.at(-1)[0], 0);
  a.get('timeline').value = 598; a.get('timeline').oninput();
  a.get('seek-ahead').onclick();
  assert.equal(a.seeks.at(-1)[0], 600);
});

test('scrubbing previews the chosen position and preserves paused playback', () => {
  const a = playingApp();
  a.state(2);
  a.get('timeline').onpointerdown();
  a.get('timeline').value = 275; a.get('timeline').oninput();
  assert.equal(a.seeks.at(-1)[0], 275);
  assert.equal(a.get('seek-time').textContent, '4:35 / 10:00');
  a.get('timeline').onchange();
  assert.equal(a.playCalls(), 0);
  assert.equal(a.get('paused').classList.contains('show'), true);
  a.get('play-toggle').onclick();
  assert.equal(a.playCalls(), 1);
});

test('touching the slider without moving it does not freeze subsequent progress updates', () => {
  const a = playingApp();
  a.get('timeline').onpointerdown(); a.get('timeline').onpointerup();
  a.position(21); a.tick();
  assert.equal(a.get('timeline').value, 21);
  a.get('play-toggle').onclick();
  assert.equal(a.pauseCalls(), 1);
});

test('rewinding clears the end-screen shield and selecting a new routine resets the timeline', () => {
  const a = playingApp();
  a.get('timeline').value = 590; a.get('timeline').oninput();
  assert.equal(a.get('card').classList.contains('endzone'), true);
  a.get('timeline').value = 100; a.get('timeline').oninput();
  assert.equal(a.get('card').classList.contains('endzone'), false);
  a.get('next').onclick();
  assert.equal(a.get('timeline').value, 0);
  assert.equal(a.get('timeline').disabled, true);
});

test('seek controls do not act before readiness or during the muted pre-roll', () => {
  const a = app({ signedIn: false });
  a.get('seek-ahead').onclick();
  a.construct(); a.ready();
  a.get('seek-ahead').onclick();
  assert.deepEqual(a.seeks, []);
});

test('Finish routine appears at thirty seconds remaining and hides when rewinding', () => {
  const a = playingApp();
  a.get('timeline').value = 569; a.get('timeline').oninput();
  assert.equal(a.get('finish-routine').hidden, true);
  a.get('finish-routine').onclick();
  assert.equal(a.stored('time'), null);
  a.get('timeline').value = 570; a.get('timeline').oninput();
  assert.equal(a.get('finish-routine').hidden, false);
  a.get('seek-back').onclick();
  assert.equal(a.get('finish-routine').hidden, true);
});

test('finishing a paused routine records credit and advances without counting it twice', () => {
  const a = playingApp(), id = a.selected();
  a.get('timeline').value = 575; a.get('timeline').oninput();
  a.state(2);
  a.get('finish-routine').onclick();
  assert.notEqual(a.selected(), id);
  const days = a.stored('doneDays');
  assert.equal(days.length, 1);
  assert.ok(a.stored('time')[days[0]][id] > 0);
  assert.equal(a.stored('sessions')[days[0]].length, 1);
  assert.equal(a.get('finish-routine').hidden, true);
  a.get('finish-routine').onclick();
  assert.deepEqual(Object.keys(a.stored('time')[days[0]]), [id]);
  assert.equal(a.get('card').classList.contains('big'), false);
});

test('signed-in completion credit goes into the next recommendation request', async () => {
  const a = app();
  a.construct();
  const id = await a.recommend();
  a.ready();
  a.state(1); a.tick();
  a.get('timeline').value = 580; a.get('timeline').oninput();
  const pending = a.get('finish-routine').onclick();
  assert.equal(a.get('finish-routine').hidden, true);
  const request = a.requests.at(-1);
  assert.match(request.url, /\/recommend$/);
  const [[day, durations]] = Object.entries(request.body.data.time);
  assert.ok(durations[id] > 0);
  assert.ok(request.body.data.days[day].length);
  a.get('finish-routine').onclick(); // no second completion while the next card loads
  await a.recommend(1); await pending;
  assert.deepEqual(Object.keys(a.stored('time')[day]), [id]);
});

test('Finish routine is unavailable while loading or during pre-roll', () => {
  const a = app({ signedIn: false });
  a.construct(); a.ready(); a.position(580); a.state(3);
  assert.equal(a.get('finish-routine').hidden, true);
  a.get('finish-routine').onclick();
  assert.equal(a.stored('time'), null);
});

test('stalled player exposes native playback and retry after ten seconds; recovery restores readiness', () => {
  const a = app({ signedIn: false });
  a.construct();
  const initial = a.instances[0];
  a.timeout(10000);
  assert.equal(a.get('poster').classList.contains('hidden'), true);
  assert.equal(a.get('player-help').hidden, false);
  const id = a.selected();
  a.get('retry-player').onclick();
  assert.equal(a.instances.length, 2);
  assert.equal(a.selected(), id); // retry does not consume another recommendation
  initial.events.onReady(); // late readiness from the destroyed player is ignored
  assert.equal(a.isReady(), false);
  a.ready();
  assert.equal(a.isReady(), true);
  assert.equal(a.get('player-help').hidden, true);
  a.timeout(10000);
  assert.equal(a.get('player-help').hidden, true);
});

test('missing API script falls back to an independent embed and follows new cards', () => {
  const a = app({ signedIn: false });
  a.timeout(10000);
  const first = a.get('yt');
  assert.match(first.src, new RegExp('/embed/' + a.selected()));
  assert.equal(a.get('player-help').hidden, false);
  a.timeout(10000);
  assert.equal(a.get('yt'), first); // repeated fallback must not restart native playback
  a.get('next').onclick();
  assert.match(a.get('yt').src, new RegExp('/embed/' + a.selected()));
  assert.notEqual(a.get('yt'), first);
  a.construct(); a.ready();
  assert.equal(a.get('player-help').hidden, true);
  assert.equal(a.isReady(), true);
});

test('a card change replaces a stalled player and ignores its late callbacks', () => {
  const a = app({ signedIn: false });
  a.construct();
  const stale = a.instances[0], initial = a.selected();
  a.get('next').onclick();
  assert.equal(a.instances.length, 2);
  assert.notEqual(a.selected(), initial);
  stale.events.onReady();
  stale.events.onStateChange({ data: 1 });
  assert.equal(a.isReady(), false);
  assert.equal(a.get('card').classList.contains('playing'), false);
  a.ready();
  assert.equal(a.loaded(), a.selected());
});

test('constructor failure reveals a usable embed rather than abandoning startup', () => {
  const a = app({ signedIn: false });
  a.context.YT.Player = function () { throw new Error('Test player unavailable'); };
  a.construct();
  assert.equal(a.get('player-help').hidden, false);
  assert.match(a.get('yt').src, new RegExp('/embed/' + a.selected()));
});

test('native fallback still lets the user record completion credit', () => {
  const a = app({ signedIn: false }), id = a.selected();
  a.timeout(10000);
  a.get('fallback-finish').onclick();
  const [day] = a.stored('doneDays');
  assert.ok(a.stored('time')[day][id] > 0);
  assert.notEqual(a.selected(), id);
  a.get('fallback-finish').onclick();
  assert.deepEqual(Object.keys(a.stored('time')[day]), [id]);
});

test('failure and retry stop the old playback timer before rebuilding the player', () => {
  const a = playingApp();
  assert.equal(a.monitoring(), true);
  a.error(5);
  assert.equal(a.monitoring(), false);
  a.get('retry-player').onclick();
  assert.equal(a.monitoring(), false);
  a.ready(); a.state(1);
  assert.equal(a.monitoring(), true);
});

test('late API attachment preserves native playback and starts progress tracking', () => {
  const a = app({ signedIn: false });
  const frame = a.get('yt');
  a.nativeState(1); // the user already started playback with YouTube's own button
  a.construct(); a.ready();
  assert.equal(a.get('yt'), frame);
  assert.deepEqual(a.cues, []);
  assert.equal(a.monitoring(), true);
  assert.equal(a.get('card').classList.contains('playing'), true);
  assert.equal(a.get('card').classList.contains('hushed'), false);
});

test('every shown card persists across Next and reload, and can be replayed without credit', () => {
  const a = app({ signedIn: false }), first = a.selected();
  a.get('next').onclick();
  assert.equal(Object.keys(a.stored('videoTimeline')).length, 2);
  const b = app({ signedIn: false, seed: { videoTimeline: a.stored('videoTimeline'), lastShown: a.stored('lastShown') } });
  const entries = b.stored('videoTimeline');
  assert.equal(Object.keys(entries).length, 3);
  const key = Object.keys(entries).find(key => entries[key].videoId === first);
  b.context.replayTimeline(key);
  assert.equal(b.selected(), first);
  assert.equal(Object.keys(b.stored('videoTimeline')).length, 4);
  assert.equal(b.stored('time'), null);
  assert.equal(b.stored('liked'), null);
  assert.equal(b.context.timelineItems(entries[key].channel).length > 0, true);
});

test('timeline distinguishes shown, started and finished appearances', () => {
  const a = app({ signedIn: false });
  const key = Object.keys(a.stored('videoTimeline'))[0];
  assert.equal(a.stored('videoTimeline')[key].startedAt, 0);
  a.construct(); a.ready(); a.state(1); a.tick();
  assert.ok(a.stored('videoTimeline')[key].startedAt);
  a.get('timeline').value = 580; a.get('timeline').oninput();
  a.get('finish-routine').onclick();
  assert.ok(a.stored('videoTimeline')[key].finishedAt);
});

test('old shown history is recovered as legacy entries, with one new entry for the current card', () => {
  const a = app({ signedIn: false, seed: { lastShown: { cacwri2wio4: 100000 } } });
  const entries = Object.values(a.stored('videoTimeline'));
  assert.equal(entries.filter(e => e.legacy).length, 1);
  assert.equal(entries.find(e => e.legacy).videoId, 'cacwri2wio4');
  assert.equal(entries.find(e => e.legacy).finishedAt, 0);
});

test('timeline batches drain without trimming older entries, and stale sync cannot erase a start', () => {
  const entries = Object.fromEntries(Array.from({ length: 300 }, (_, i) => ['event-batch-' + i, {
    videoId: 'cacwri2wio4', mode: 'morning', shownAt: 1000 + i,
    title: 'Routine', channel: 'Creator', length: '6:51', startedAt: 0, finishedAt: 0, legacy: false,
  }]));
  const a = app({ signedIn: false, seed: { videoTimeline: entries } });
  const batch = a.local().timeline;
  assert.equal(Object.keys(batch).length, 200);
  const emptyData = { days: {}, time: {}, shown: {}, liked: {}, blocked: {} };
  a.context.applySynced({ ...emptyData, timeline: batch });
  assert.equal(a.stored('timelinePending').length, 101);
  assert.equal(Object.keys(a.stored('videoTimeline')).length, 301);
  a.construct(); a.ready(); a.state(1); a.tick();
  const latestKey = a.stored('timelinePending').at(-1), latest = a.stored('videoTimeline')[latestKey];
  assert.ok(latest.startedAt);
  a.context.applySynced({ ...emptyData, timeline: { [latestKey]: { ...latest, startedAt: 0 } } });
  assert.ok(a.stored('videoTimeline')[latestKey].startedAt);
  assert.ok(a.stored('timelinePending').includes(latestKey));
});

test('explicit timeline replay can recover a thumbed-down card without changing automatic exclusions', () => {
  const a = app({ signedIn: false }), first = a.selected();
  const key = Object.keys(a.stored('videoTimeline'))[0];
  a.context.setBlocked(first, true); a.get('next').onclick();
  assert.notEqual(a.selected(), first);
  a.context.replayTimeline(key);
  a.context.applySynced(a.local());
  assert.equal(a.selected(), first);
  assert.deepEqual(a.stored('time'), {});
  a.get('next').onclick();
  assert.notEqual(a.selected(), first);
});

test('one searchable library contains liked videos and personal additions', () => {
  const a = app({ signedIn: false });
  const id = a.selected(); a.context.setLiked(id, true);
  a.get('favs').onclick();
  assert.equal(a.get('recent-sheet').classList.contains('show'), true);
  assert.equal(a.context.libraryItems().length, 1);
  assert.equal(a.context.libraryItems('this title does not exist').length, 0);
  a.get('library-view').value='recent'; a.get('library-view').onchange();
  assert.ok(a.context.timelineItems().some(([,e]) => e.videoId === id));
  assert.equal(a.get('recent-sheet').classList.contains('show'), true);
});

test('adding a video to both rotations persists without changing playback, likes or credit', () => {
  const a = app({ signedIn: false }), original = a.selected();
  a.context.importFixture = { type: 'video', videos: [{ id: 'newVid12345', title: 'My routine', channel: 'My creator', length: '20:00' }], selected: new Set(['newVid12345']) };
  vm.runInContext('importPreview = importFixture; saveImport();', a.context);
  assert.equal(Object.keys(a.stored('personalVideos')).length, 2);
  assert.equal(a.selected(), original);
  assert.equal(a.stored('time'), null); assert.equal(a.stored('liked'), null);
  assert.ok(vm.runInContext('pool("morning").some(v => v[0] === "newVid12345")', a.context));
  assert.ok(vm.runInContext('pool("evening").some(v => v[0] === "newVid12345")', a.context));
  const b = app({ signedIn: false, seed: {personalVideos: a.stored('personalVideos')} });
  b.get('library-view').value='added'; b.get('library-view').onchange();
  assert.equal(b.context.libraryItems('My creator').length, 1);
});

for (const [mode, hour] of [['morning', 10], ['evening', 22]]) {
test(`signed-in personal metadata joins ${mode} requests and stale sync cannot undo removal`, async () => {
  const v = {id:'newVid12345',mode,title:'Personal routine',channel:'Creator',length:'20:00',updatedAt:1000,removed:false};
  const key = `${mode}:${v.id}`;
  const a=app({hour,seed:{personalVideos:{[key]:v}}});
  assert.equal(a.requests[0].body.mode, mode);
  assert.ok(a.requests[0].body.ids.includes(v.id));
  assert.equal(a.requests[0].body.data.library[key].title, v.title);
  await a.recommend();
  const d={days:{},time:{},liked:{},blocked:{},library:{[key]:{...v,removed:true,updatedAt:2000}}};
  a.context.applySynced(d); a.context.applySynced({...d,library:{[key]:v}});
  assert.equal(a.stored('personalVideos')[key].removed,true);
  assert.equal(vm.runInContext(`pool("${mode}").some(v => v[0] === "newVid12345")`,a.context),false);
});
}

test('creator selection imports only chosen videos and saves a reusable creator source', () => {
  const a=app({signedIn:false});
  a.context.importFixture={type:'creator',creator:{id:'UCU0DZhN-8KFLYO6beSaYljg',title:'Tom Merrick'},videos:[{id:'newVid12345',title:'Selected bedtime routine',channel:'Creator',length:'12:00',mode:'evening'},{id:'otherVid123',title:'Unselected routine',channel:'Creator',length:'10:00'}],selected:new Set(['newVid12345'])};
  vm.runInContext('importPreview=importFixture; saveImport()',a.context);
  assert.deepEqual(Object.keys(a.stored('personalVideos')),['evening:newVid12345']);
  assert.equal(a.stored('creators')['evening:UCU0DZhN-8KFLYO6beSaYljg'].title,'Tom Merrick');
});

test('an added routine still receives its full completion time through Finish routine', () => {
  const v={id:'newVid12345',mode:'morning',title:'Personal routine',channel:'Creator',length:'20:00',updatedAt:1000,removed:false};
  const a=app({signedIn:false,seed:{personalVideos:{['morning:'+v.id]:v}}});
  a.context.playLibraryVideo([v.id,v.title,v.channel,v.length],'morning');
  a.construct(); a.duration(1200); a.ready(); a.state(1); a.tick();
  a.get('timeline').value=1180; a.get('timeline').oninput();
  assert.equal(a.get('finish-routine').hidden,false); a.get('finish-routine').onclick();
  const [day]=a.stored('doneDays'); assert.equal(a.stored('time')[day][v.id],1200);
  assert.ok(Object.values(a.stored('videoTimeline')).some(e=>e.videoId===v.id && e.finishedAt));
});

test('editing the one search field discards a stale URL lookup and uses inferred context', async () => {
 const a=app({signedIn:false}); a.get('timeline-search').value='https://youtu.be/newVid12345';
 const stale=a.context.findImport();
 a.get('timeline-search').value='https://youtu.be/otherVid123'; a.get('timeline-search').oninput();
 a.get('library-time').value='morning';a.get('library-time').onchange();
 await a.respond({type:'video',videos:[{id:'newVid12345',title:'Stale morning routine',channel:'Creator',length:'6:51',mode:'morning'}]}); await stale;
 assert.equal(a.get('import-save').hidden,true);
 const latest=a.context.findImport();
 await a.respond({type:'video',videos:[{id:'otherVid123',title:'Bedtime stretch',channel:'Creator',length:'13:54',mode:'evening'}]}); await latest;
 a.get('import-save').onclick();
 assert.deepEqual(Object.keys(a.stored('personalVideos')),['evening:otherVid123']);
});

test('a timed-out URL search shows retry without interrupting playback', async () => {
 const a=app({signedIn:false}), id=a.selected();
 a.get('timeline-search').value='https://youtu.be/newVid12345';
 const pending=a.context.findImport(); a.timeout(20000); await pending;
 assert.match(a.get('import-status').textContent,/took too long/);
 assert.equal(a.get('import-retry').hidden,false); assert.equal(a.get('import-save').hidden,true);
 assert.equal(a.selected(),id); assert.match(a.get('yt').src,new RegExp(id));
});

test('a known URL uses the library match instead of offering a duplicate import', () => {
 const a=app({signedIn:false});
 a.get('timeline-search').value='https://youtu.be/cacwri2wio4?si=share'; a.get('timeline-search').oninput(); a.timeout(350);
 assert.equal(a.requests.length,0);assert.equal(a.get('import-save').hidden,true);
 assert.match(a.get('import-status').textContent,/Already in your library/);
});

test('Next and reload circulate uncompleted cards despite old shown history', () => {
 const original=app({signedIn:false}), m=vm.runInContext('mode',original.context);
 const all=Object.values(original.context.VIDEOS).flat().map(v=>v[0]), available=original.context.VIDEOS[m].slice(0,2).map(v=>v[0]);
 const seed={lastShown:Object.fromEntries(available.map((id,i)=>[id,1000+i])),blocked:all.filter(id=>!available.includes(id))};
 const a=app({signedIn:false,seed});
 for(let i=0;i<8;i++){assert.ok(available.includes(a.selected()));a.get('next').onclick();}
 assert.deepEqual(a.stored('watched'),{}); assert.equal(a.get('card').hidden,false);
 assert.ok(Object.values(a.stored('videoTimeline')).every(e=>!e.startedAt&&!e.finishedAt));
 const b=app({signedIn:false,seed:{...seed,lastShown:a.stored('lastShown'),videoTimeline:a.stored('videoTimeline'),watched:a.stored('watched')}});
 assert.ok(available.includes(b.selected())); assert.deepEqual(b.stored('watched'),{});
 b.get('down').onclick(); const disliked=b.stored('blocked').find(id=>available.includes(id));
 for(let i=0;i<4;i++){assert.notEqual(b.selected(),disliked); b.get('next').onclick();}
});

test('starting a routine does not consume it; reaching completion credit does', () => {
 const a=app({signedIn:false}),id=a.selected(); a.construct();a.ready();a.state(1);a.tick();
 assert.deepEqual(a.stored('watched'),{});
 a.position(480);a.tick(); assert.ok(a.stored('watched')[id]);
 assert.ok(a.local().watched[id]);
});

test('embedding restrictions do not silently save a thumbs-down', () => {
 const a=app({signedIn:false}),id=a.selected();a.construct();a.ready();a.error(101);
 assert.equal(a.selected(),id);assert.equal(a.stored('blocked')?.includes(id)||false,false);
 assert.equal(a.get('player-help').hidden,false);assert.deepEqual(a.stored('watched'),{});
});

test('time and text filters compose across recent, liked and added lists',()=>{
 const videos=[{id:'newVid12345',title:'General fixture',mode:'morning'},{id:'newVid12345',title:'General fixture',mode:'evening'},{id:'otherVid123',title:'Bedtime fixture',mode:'evening'},{id:'mornVid1234',title:'Morning fixture',mode:'morning'}];
 const library=Object.fromEntries(videos.map(v=>[`${v.mode}:${v.id}`,{...v,channel:'Fixture Creator',length:'10:00',updatedAt:1000,removed:false}]));
 const timeline=Object.fromEntries(videos.map((v,i)=>['event-fixture-'+i,{videoId:v.id,title:v.title,mode:v.mode,channel:'Fixture Creator',length:'10:00',shownAt:1000+i}]));
 const a=app({signedIn:false,seed:{personalVideos:library,videoTimeline:timeline,liked:[...new Set(videos.map(v=>v.id))]}});
 a.get('recent').onclick();a.get('timeline-search').value='Fixture Creator';a.get('timeline-search').oninput();
 a.get('library-time').value='evening';a.get('library-time').onchange();
 assert.equal(a.context.timelineItems('Fixture Creator').length,2);
 assert.ok(a.context.timelineItems('Fixture Creator').every(([,e])=>e.mode==='evening'));
 for(const view of ['liked','added']){
  a.get('library-view').value=view;a.get('library-view').onchange();
  assert.equal(a.context.libraryItems('Fixture Creator').length,2);
  assert.ok(a.context.libraryItems('Fixture Creator').every(e=>e.m==='evening'));
  assert.equal(a.context.libraryItems('Morning fixture').length,0);
 }
 a.get('library-time').value='all';a.get('library-time').onchange();
 assert.equal(a.context.libraryItems('Fixture Creator').length,3); // both-pool routine is one row
});

const kneeRows = JSON.parse(html.match(/const kneeVideos = (\[[\s\S]*?\]);/)[1].replace(/,\s*\]$/, ']'));
const kneeIds = kneeRows.map(v => v[0]);
const fortnight = 14 * 86400000;

test('AM/PM share a daily pick, optional completions count, and General resumes the current pool', () => {
  const a = app({signedIn:false});
  const original = a.selected();
  a.get('up').onclick();
  const now = Date.now();
  a.context.Date.now = () => now;
  a.get('knee').onclick();
  assert.equal(a.stored('kneeUntil'), now + fortnight);
  assert.equal(a.get('knee-note').hidden, false);
  const first = a.selected();
  assert.ok(kneeIds.includes(first));
  a.context.markDone();
  a.get('mode').onclick();
  assert.equal(a.selected(), first);
  a.get('next').onclick();
  const second = a.selected();
  assert.ok(kneeIds.includes(second) && second !== first);
  a.context.markDone();
  assert.equal(a.get('daily-pick').hidden, false);
  a.get('daily-pick').onclick();
  assert.equal(a.selected(), first);
  assert.equal(a.get('daily-pick').hidden, true);
  const seconds = id => kneeRows.find(v => v[0] === id)[3].split(':').reduce((a,b) => a*60 + Number(b),0);
  assert.deepEqual(Object.values(a.stored('time'))[0], {[first]:seconds(first), [second]:seconds(second)});
  assert.deepEqual(Object.values(a.stored('sessions'))[0], ['morning','evening']);
  a.get('general').onclick();
  assert.equal(a.stored('kneeUntil'), 0);
  assert.ok(a.context.VIDEOS.evening.some(v => v[0] === a.selected()));
  assert.ok(a.stored('liked').includes(original));
  assert.ok([first,second].every(id => a.stored('watched')[id]));
  assert.equal(a.get('knee-note').hidden, true);
});

test('Knee focus survives reload, never renews on next, and expires on an open page or cold start', () => {
  const kneeUntil = Date.now() + 50000;
  const a = app({signedIn:false, seed:{kneeUntil}});
  assert.ok(kneeIds.includes(a.selected()));
  a.context.Date.now = () => kneeUntil - 1;
  a.get('knee').onclick();
  a.get('next').onclick();
  assert.equal(a.stored('kneeUntil'), kneeUntil);
  a.context.Date.now = () => kneeUntil;
  a.timeout(1);
  assert.equal(a.stored('kneeUntil'), 0);
  assert.ok(a.context.VIDEOS.morning.some(v => v[0] === a.selected()));
  const b = app({signedIn:false, seed:{kneeUntil:Date.now()-1}});
  assert.ok(!kneeIds.includes(b.selected()));
  assert.equal(b.stored('kneeUntil'), 0);
});

test('signed-in focus merges dislikes before repeat selection and never requests a refill', async () => {
  const a = app({seed:{kneeUntil:Date.now()+50000}});
  const data = {days:{}, time:{}, shown:{}, liked:{}, blocked:Object.fromEntries(kneeIds.filter(id=>id!==kneeIds[1]).map(id=>[id,[1,1]])), watched:{[kneeIds[1]]:1}};
  assert.equal(a.selected(), undefined);
  await a.respond({data});
  assert.equal(a.selected(), kneeIds[1]);
  a.get('up').onclick();
  a.get('next').onclick();
  assert.equal(a.requests[1].body.data.liked[kneeIds[1]][0], 1);
  assert.equal(Object.values(a.requests[1].body.data.timeline)[0].videoId, kneeIds[1]);
  await a.respond({data:a.requests[1].body.data});
  assert.equal(a.selected(), kneeIds[1]);
  a.get('down').onclick();
  await a.respond({data:a.requests[2].body.data});
  assert.equal(a.get('card').hidden, true);
  assert.ok(a.requests.every(r => r.url.endsWith('/sync') && !('kneeUntil' in r.body.data)));
  a.get('general').onclick();
  assert.ok(a.requests.at(-1).url.endsWith('/recommend'));
  assert.ok(kneeIds.every(id => !a.requests.at(-1).body.baseIds.includes(id)));
  const id = await a.recommend();
  assert.equal(a.selected(), id);
});

test('a late General offer cannot replace focus, and a failed sync cannot fall through to General', async () => {
  const a = app();
  a.get('knee').onclick();
  await a.recommend();
  assert.equal(a.selected(), undefined);
  await a.respond({}, 503);
  assert.equal(a.get('card').hidden, true);
  a.get('next').onclick();
  await a.respond({data:a.local()});
  assert.ok(kneeIds.includes(a.selected()));
  assert.ok(a.requests.slice(1).every(r => r.url.endsWith('/sync')));
});

test('expansion preserves the YouTube frame, paused position and history when browser fullscreen is unavailable or denied', async () => {
  const a = playingApp(), card = a.get('card'), frame = a.get('yt');
  assert.equal(frame.allowFullscreen, true);
  assert.equal(new URL(frame.src).searchParams.get('fs'), '1');
  a.state(2);
  const timeline = a.stored('videoTimeline');
  const toggle = a.get('size-btn').onclick;
  for (const supported of [false, true]) {
    let requested = false;
    a.context.document.fullscreenEnabled = supported;
    card.requestFullscreen = async () => { requested = true; throw new Error('Unavailable'); };
    await toggle();
    assert.equal(card.classList.contains('big'), false);
    await toggle();
    assert.equal(requested, supported);
    assert.equal(card.classList.contains('big'), true);
    assert.equal(a.get('yt'), frame);
    assert.equal(a.get('paused').classList.contains('show'), true);
    assert.deepEqual(a.stored('videoTimeline'), timeline);
    assert.equal(a.instances.length, 1);
    assert.deepEqual(a.cues, []);
    assert.deepEqual(a.seeks, []);
    assert.equal(a.playCalls(), 0);
  }
});

test('22 distinct knee videos match the reviewed sources and stay outside both General catalogs', () => {
  const a = app({signedIn:false});
  const doc = fs.readFileSync(path.join(root,'docs/knee-videos.md'),'utf8');
  assert.equal(new Set(kneeIds).size,22);
  for (const [id, title, creator, length] of kneeRows) {
    assert.match(id,/^[\w-]{11}$/);
    assert.ok(title && creator && /^\d+:\d\d$/.test(length));
    assert.ok(doc.includes('watch?v=' + id + ')'));
    assert.ok(!Object.values(a.context.VIDEOS).flat().some(v=>v[0]===id));
  }
});

test('14 distinct local dates agree across account states despite browsing and completed videos', async () => {
  const start = new Date(2026,2,5,12);
  const end = +start + fortnight;
  for (const n of [0, 8]) {
    const blocked = kneeIds.slice(0,n);
    const seed = {blocked, watched:Object.fromEntries(kneeIds.map(id=>[id,1]))};
    const guest = app({signedIn:false, seed});
    const account = app({seed});
    await account.recommend();
    // The account mock echoes the locally merged blocked set on focus requests.
    const picks = new Set();
    for (let day=0;day<14;day++) {
      const now = new Date(start); now.setDate(now.getDate()+day);
      for (const a of [guest,account]) {
        a.context.Date.now = () => +now;
        if (!day) a.get('knee').onclick(); else a.context.refreshFocus();
      }
      await account.respond({data:{...account.local(),blocked:guest.local().blocked}});
      const primary = guest.selected();
      assert.ok(kneeIds.includes(primary) && !blocked.includes(primary));
      assert.equal(account.selected(),primary);
      assert.ok(!picks.has(primary));
      picks.add(primary);
      for (let j=0;j<=day%4;j++) guest.get('next').onclick();
      assert.notEqual(guest.selected(),primary);
      assert.equal(guest.stored('kneeUntil'),end);
      assert.equal(account.stored('kneeUntil'),end);
    }
    assert.equal(picks.size,14);
    assert.ok(account.requests.slice(1).every(r=>r.url.endsWith('/sync')));
  }
});

test('Next visits all 22 once, excludes dislikes, and reload returns to today’s pick', () => {
  const a=app({signedIn:false});
  a.get('knee').onclick();
  const first=a.selected(), seen=new Set();
  for(let i=0;i<22;i++){ seen.add(a.selected()); a.get('next').onclick(); }
  assert.equal(seen.size,22);
  assert.equal(a.selected(),first);
  a.get('next').onclick();
  const skipped=a.selected();
  a.get('down').onclick();
  for(let i=0;i<22;i++){assert.notEqual(a.selected(),skipped);a.get('next').onclick();}
  const seed=Object.fromEntries(['blocked','kneeUntil','videoTimeline','lastShown'].map(key=>[key,a.stored(key)]));
  assert.equal(app({signedIn:false,seed}).selected(),first);
});

test('short demos use the 80 percent threshold before offering Finish', () => {
  const a=app({signedIn:false,seed:{kneeUntil:Date.now()+50000}});
  a.context.show(kneeRows.find(v=>v[0]==='68uVN8s-Js0'),false);
  a.construct(); a.ready(); a.duration(17); a.position(2); a.state(1); a.tick();
  assert.equal(a.get('finish-routine').hidden,true);
  a.position(14); a.tick();
  assert.equal(a.get('finish-routine').hidden,false);
});
