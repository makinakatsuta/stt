// v3.31.69：試合終了後に中断メニューを開かない／空振り音／使われていないコードとログの整理。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { engineScript } = require('./helpers/load-engine.cjs');

const soundCalls = [];
const elements = new Map();
function element(id) {
  if (!elements.has(id)) {
    elements.set(id, { id, hidden: false, textContent: '', innerHTML: '', dataset: {},
      classList: { add() {}, remove() {}, contains: () => false },
      setAttribute() {}, removeAttribute() {}, addEventListener() {}, focus() {},
      querySelectorAll: () => [] });
  }
  return elements.get(id);
}
const context = vm.createContext({
  document: { getElementById: element, get activeElement() { return null; } },
  window: {}, Date, Math, console,
  sounds: new Proxy({}, { get: (_, name) => (...args) => soundCalls.push([name, ...args]) }),
  narrator: { speak() {}, stop() {} }
});
vm.runInContext(fs.readFileSync('docs/js/constants.js', 'utf8').replace(/export \{[^}]+\};/, '') + '\n' +
  engineScript() + '\nglobalThis.Engine = GameEngine;\nglobalThis.C = { PADDLE_WIDTH, Y_DEFENSE_P1, STATE_RALLY };', context);
const { PADDLE_WIDTH, Y_DEFENSE_P1, STATE_RALLY } = context.C;

function game(extra = {}) {
  const g = Object.create(context.Engine.prototype);
  Object.assign(g, { mode: 'cpu', role: 1, serverRole: 1, difficulty: 'normal', keys: {},
    ball: {}, p1: { x: 350 }, p2: { x: 350 }, scores: { p1: 0, p2: 0 }, gameScores: { p1: 2, p2: 0 },
    maxScore: 11, matchGames: 3, net: { send() {} },
    screens: { play: { classList: { contains: () => false } } },
    clearGameplayTasks() {}, scheduleGameplayTask() {}, stopLoop() {}, startLoop() {},
    pauseGameplayTasks() {}, changeScreen() {}, prepareServeSequence() {}, addRipple() {},
    recordRallyReturn() {}, ...extra });
  return g;
}

// 1. 試合終了後は「得点」「中断メニュー」を隠し、Esc やボタンからも中断メニューを開かない。
const finished = game();
finished.finishMatch(1);
assert.equal(finished.matchOver, true);
assert.equal(element('btn-score').hidden, true);
assert.equal(element('btn-quit-game').hidden, true);
let paused = 0;
finished.pauseGameplayTasks = () => paused++;
finished.showQuitConfirmation();
assert.equal(finished.isGameplayPaused, undefined, 'a finished match is not paused');
assert.equal(paused, 0);

// 次の試合を始めると、ボタンを元に戻し、中断メニューも開けるようになる。
finished.startNewMatch();
assert.equal(finished.matchOver, false);
assert.equal(element('btn-score').hidden, false);
assert.equal(element('btn-quit-game').hidden, false);
finished.showQuitConfirmation();
assert.equal(finished.isGameplayPaused, true);
assert.equal(paused, 1);

// CSS：.btn の inline-flex に負けずに隠れる。
const css = fs.readFileSync('docs/styles.css', 'utf8');
assert.match(css, /\.play-buttons \.btn\[hidden\] \{ display: none; \}/);

// 2. 空振りしたときは、ラケットの位置から空振り音を鳴らす。当たったときは鳴らさない。
function swing(ballX) {
  soundCalls.length = 0;
  const g = game({ state: STATE_RALLY });
  g.ball = { x: ballX, y: Y_DEFENSE_P1 - 10, vx: 0, vy: 5, active: true };
  return { hit: g.tryPlayerReturn(), whiffs: soundCalls.filter(c => c[0] === 'playWhiffSound') };
}
const miss = swing(20);
assert.equal(miss.hit, false);
assert.deepEqual(miss.whiffs, [['playWhiffSound', 350 + PADDLE_WIDTH / 2, Y_DEFENSE_P1]]);
const hit = swing(350 + PADDLE_WIDTH / 2);
assert.equal(hit.hit, true);
assert.equal(hit.whiffs.length, 0);
// ラリー中でないとき（ボールが止まっている等）は空振り音も鳴らさない。
soundCalls.length = 0;
assert.equal(game({ state: STATE_RALLY, ball: { active: false } }).tryPlayerReturn(), false);
assert.equal(soundCalls.length, 0);

// 空振り音は、実音源だけを鳴らす方針（assetsOnly）の例外として合成音で鳴らす。
const soundSource = fs.readFileSync('docs/js/sound-system.js', 'utf8');
const whiff = soundSource.slice(soundSource.indexOf('  playWhiffSound('), soundSource.indexOf('\n  }\n', soundSource.indexOf('  playWhiffSound(')));
assert.ok(whiff.length > 0);
assert.doesNotMatch(whiff, /assetsOnly\) return/);
assert.match(whiff, /this\.noiseBuffer/);

// 4・5. 使われていない自動追尾のコードと、返球判定ごとの console.debug を残さない。
const physics = fs.readFileSync('docs/js/engine-physics.js', 'utf8');
assert.doesNotMatch(physics, /console\.debug/);
const assist = physics.slice(physics.indexOf('  getBallAssistKeys()'), physics.indexOf('  tryPlayerReturn()'));
assert.equal((assist.match(/return /g) || []).length, 1);
assert.doesNotMatch(assist, /\/\*/);

console.log('Passed no pause after match end, hidden play buttons, whiff sound on missed swings, and dead-code/log cleanup.');
