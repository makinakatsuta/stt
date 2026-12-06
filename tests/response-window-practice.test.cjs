// v3.31.65：
// C. CPU対戦で、選手の応答時間（10秒・5秒）を案内が実際に流れ始めた時点から数える（最大1.5秒。縮めない）
// J. 練習用に、サービスの時間制限をなくす設定（既定オフ・保存・CPU対戦のみ）
const assert = require('node:assert/strict');
const { engineSource, engineScript } = require('./helpers/load-engine.cjs');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync('docs/index.html', 'utf8');
const source = engineSource();

// ---------- C-1. 音声システム：案内が流れ始めたときに onStart を1回だけ呼ぶ ----------
let now = 0, nextId = 0;
const timers = new Map(), spoken = [], updates = [];
const announcer = { set textContent(t) { updates.push(t); }, get textContent() { return updates.at(-1); } };
const speechContext = vm.createContext({
  window: { speechSynthesis: { getVoices: () => [], cancel() {}, speak: u => spoken.push(u) } },
  document: { getElementById: id => (id === 'sr-announcer' ? announcer : null) },
  SpeechSynthesisUtterance: function (text) { this.text = text; },
  readSetting: () => null, writeSetting() {},
  setTimeout: (fn, delay) => { const id = ++nextId; timers.set(id, { fn, at: now + delay }); return id; },
  clearTimeout: id => timers.delete(id), Date: { now: () => now }, console: { ...console, debug() {} },
});
vm.runInContext(fs.readFileSync('docs/js/speech-system.js', 'utf8').replace(/^import .*;\r?\n/gm, '')
  .replace('export class', 'class').replace('export const narrator', 'const narrator') + '\nglobalThis.speech = narrator;', speechContext);
const s = speechContext.speech;
const advance = ms => {
  const target = now + ms;
  for (;;) {
    const next = [...timers].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
    if (!next) break;
    now = next[1].at; timers.delete(next[0]); next[1].fn();
  }
  now = target;
};

// 内蔵音声：発声の開始（onstart）で呼ばれ、2回目の onstart では呼ばれない。
let builtinStarts = 0;
s.speak('いきます', false, false, () => builtinStarts++);
assert.equal(builtinStarts, 0, 'not before the engine starts speaking');
spoken.at(-1).onstart({});
spoken.at(-1).onstart({});
assert.equal(builtinStarts, 1);
// 停止された案内では呼ばれない。onStart なしの従来の呼び出しもそのまま動く。
let stoppedStarts = 0;
s.speak('はい', false, false, () => stoppedStarts++);
const stoppedUtterance = spoken.at(-1);
s.stop();
stoppedUtterance.onstart({});
assert.equal(stoppedStarts, 0);
s.speak('従来の呼び出し');
spoken.at(-1).onstart({});

// スクリーンリーダー方式：通知領域に書き込んだ時点で呼ばれる。前の通知の待ち時間の分だけ遅れる。
s.setSpeechMode('screen-reader');
const srStarts = [];
s.speak('プレー。CPUのサーブです。', true, false, () => srStarts.push(['play', now]));
advance(50);
s.speak('いきます', false, false, () => srStarts.push(['ikimasu', now]));
advance(100);
assert.deepEqual(srStarts.map(x => x[0]), ['play'], 'queued call has not been written yet');
advance(3000);
assert.deepEqual(srStarts.map(x => x[0]), ['play', 'ikimasu']);
assert.equal(announcer.textContent, 'いきます');
assert.ok(srStarts[1][1] - srStarts[0][1] >= 1200, 'the second call waits for the first call window');

// ---------- C-2. ルール：応答時間の起点を後ろへずらす（CPU対戦のみ・最大1.5秒・縮めない） ----------
let clock = 10000;
let lastOnStart = null;
const rulesContext = vm.createContext({
  document: { getElementById: () => null }, window: {}, console,
  Date: { now: () => clock }, Math,
  sounds: new Proxy({}, { get: () => () => {} }),
  narrator: { speak: (text, isReferee, isTest, onStart) => { lastOnStart = onStart; } },
});
vm.runInContext(fs.readFileSync('docs/js/constants.js', 'utf8').replace(/export \{[^}]+\};/, '') + '\n' +
  engineScript() + '\nglobalThis.Engine = GameEngine;', rulesContext);
const game = props => Object.assign(Object.create(rulesContext.Engine.prototype), { mode: 'cpu', isGameplayPaused: false, ...props });

let g = game();
g.speakAndStartResponseWindow('いきます', false);
assert.equal(g.stateStartTime, 10000);
clock = 10800; lastOnStart();
assert.equal(g.stateStartTime, 10800, 'starts when the call is actually heard');

g = game(); clock = 20000;
g.speakAndStartResponseWindow('はい', false);
clock = 24000; lastOnStart();
assert.equal(g.stateStartTime, 21500, 'shift is capped at 1.5 seconds');

g = game(); clock = 30000;
g.speakAndStartResponseWindow('はい', false);
const staleStart = lastOnStart;
clock = 30200;
g.speakAndStartResponseWindow('プレー。あなたのサーブです。', true); // 次の応答時間が始まった
clock = 30900; staleStart();
assert.equal(g.stateStartTime, 30200, 'an old call never moves a newer window');

g = game(); clock = 40000;
g.speakAndStartResponseWindow('いきます', false);
g.isGameplayPaused = true;
clock = 40500; lastOnStart();
assert.equal(g.stateStartTime, 40000, 'ignored while paused');

g = game(); clock = 50000;
g.stateStartTime = 0;
g.speakAndStartResponseWindow('いきます', false);
g.stateStartTime = 52000; // 中断からの再開で起点が後ろへずれた後
clock = 51000; lastOnStart();
assert.equal(g.stateStartTime, 52000, 'never shortens the window');

g = game({ mode: 'online' }); clock = 60000;
g.speakAndStartResponseWindow('プレー。あなたのサーブです。', true);
assert.equal(lastOnStart, null, 'online play keeps the shared start time');

// CPUの「いきます」「はい」と「プレー」が、この起点の仕組みを使っている。
for (const call of ['"いきます", false', '"はい", false', '`${selection}プレー。${this.getServerName()}のサーブです。`, true']) {
  assert.ok(source.includes(`this.speakAndStartResponseWindow(${call})`), call);
}

// ---------- J. 練習用：サービスの時間制限をなくす ----------
const tag = html.match(/<input type="checkbox" id="chk-no-time-limit"[^>]*>/);
assert.ok(tag, 'practice checkbox exists');
assert.doesNotMatch(tag[0], /\schecked/, 'off by default');
assert.match(tag[0], /aria-describedby="no-time-limit-hint"/);
assert.match(html, /<label for="chk-no-time-limit">サービスの時間制限をなくす（CPU対戦の練習用）<\/label>/);
assert.match(html, /<h3 class="settings-heading">練習<\/h3>\s*<fieldset class="display-settings-panel practice-panel">\s*<legend class="sr-only">練習<\/legend>/);
assert.match(html, /<strong>練習（起動画面）<\/strong>/);
assert.match(source, /readSetting\('stt_no_serve_time_limit'\) === 'true'/);
assert.match(source, /writeSetting\('stt_no_serve_time_limit', noTimeLimitCheckbox\.checked \? 'true' : 'false'\)/);

const awarded = [];
const timeoutGame = props => game({ state: vm.runInContext('STATE_PRE_SERVE_READY', rulesContext), serverRole: 1,
  gameStartTime: 0, expediteRuleActive: false, scores: { p1: 0, p2: 0 },
  awardPointTo: (winner, reason) => awarded.push([winner, reason]), ...props });
for (const [state, seconds] of [['STATE_PRE_SERVE_READY', 11], ['STATE_PRE_SERVE_HEARD', 6], ['STATE_SERVE_WAITING', 6]]) {
  const st = vm.runInContext(state, rulesContext);
  clock = 100000;
  timeoutGame({ state: st, stateStartTime: clock - seconds * 1000 }).checkTimeouts();
  timeoutGame({ state: st, stateStartTime: clock - seconds * 1000, noServeTimeLimit: true }).checkTimeouts();
  timeoutGame({ state: st, stateStartTime: clock - seconds * 1000, noServeTimeLimit: true, mode: 'online' }).checkTimeouts();
}
assert.deepEqual(awarded.map(a => a[1]), ['overtime', 'overtime', 'overtime', 'overtime', 'overtime', 'overtime'],
  'default and online keep overtime; the CPU practice setting removes it');

console.log('Passed heard-call response windows (capped, never shorter, CPU only) and the CPU-only no-time-limit practice setting.');
