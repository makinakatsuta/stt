// ゲームの速さが画面の更新頻度（60Hz・120Hz・144Hz など）に左右されないことを確かめる。
// 物理計算は 1 回 = 1/60 秒で調整されているため、どの更新頻度でも 1 秒あたり約 60 回呼ばれるべき。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { engineSource } = require('./helpers/load-engine.cjs');

const source = engineSource();
const constants = fs.readFileSync('docs/js/constants.js', 'utf8').replace(/export \{[^}]+\};/, '');
const loopConstants = source.match(/const PHYSICS_STEP_MS[\s\S]*?const PHYSICS_STEP_TOLERANCE_MS = .*;/)[0];
const loopMethods = source.slice(source.indexOf('  startLoop() {'), source.indexOf('\n}\n', source.indexOf('  stopLoop() {')));

function makeGame() {
  let pending = null;
  let nextId = 1;
  const context = vm.createContext({
    requestAnimationFrame: cb => { pending = cb; return nextId++; },
    cancelAnimationFrame: () => { pending = null; },
  });
  vm.runInContext(constants + '\n' + loopConstants + '\nclass Loop {\n' + loopMethods + '\n}\nthis.Loop = Loop;', context);
  const game = new context.Loop();
  game.state = vm.runInContext('STATE_RALLY', context);
  game.menuState = vm.runInContext('STATE_MENU', context);
  game.steps = 0;
  game.draws = 0;
  game.updatePhysics = function () { this.steps++; };
  game.draw = function () { this.draws++; };
  return { game, frame: time => { const cb = pending; pending = null; if (cb) cb(time); }, hasPending: () => pending !== null };
}

function run(hz, seconds, jitter = 0) {
  const { game, frame } = makeGame();
  game.startLoop();
  const interval = 1000 / hz;
  let time = 0;
  for (let i = 0; i < hz * seconds; i++) {
    time += interval + (i % 2 === 0 ? jitter : -jitter);
    frame(time);
  }
  return game;
}

for (const hz of [30, 60, 75, 90, 120, 144, 240]) {
  const game = run(hz, 10);
  const perSecond = game.steps / 10;
  assert.ok(Math.abs(perSecond - 60) <= 1, `${hz}Hz: physics should run ~60 times/s, got ${perSecond}`);
  assert.equal(game.draws, hz * 10, `${hz}Hz: draw once per displayed frame`);
}

// 60Hz でフレーム間隔がぶれても、1 フレームに 1 回ずつ計算する（カクつかない）。
{
  const { game, frame } = makeGame();
  game.startLoop();
  let time = 0;
  const perFrame = [];
  for (let i = 0; i < 600; i++) {
    time += 1000 / 60 + (i % 2 === 0 ? 1.2 : -1.2);
    const before = game.steps;
    frame(time);
    perFrame.push(game.steps - before);
  }
  assert.ok(perFrame.every(n => n === 1), 'jittery 60Hz frames run exactly one physics step each');
}

// タブ切り替えなどで長く止まった後も、一気に進めすぎない。
{
  const { game, frame } = makeGame();
  game.startLoop();
  frame(0);
  const before = game.steps;
  frame(30000);
  assert.ok(game.steps - before <= 5, 'a long pause catches up at most a few steps');
}

// 計算中にループが止められたら（試合終了・中断）、そのフレームの残りは処理しない。
{
  const { game, frame, hasPending } = makeGame();
  game.startLoop();
  frame(0);
  game.updatePhysics = function () { this.steps++; this.stopLoop(); };
  frame(100);
  assert.equal(hasPending(), false, 'stopLoop() inside physics stops the loop');
  const draws = game.draws;
  frame(200);
  assert.equal(game.draws, draws, 'no further drawing after stopLoop()');
}

// 計算中に新しいループが始まっても（新しい試合の開始）、ループが二重にならない。
{
  const { game, frame } = makeGame();
  game.startLoop();
  frame(0);
  let restarted = false;
  game.updatePhysics = function () {
    this.steps++;
    if (!restarted) { restarted = true; this.startLoop(); }
  };
  frame(1000 / 60);
  game.updatePhysics = function () { this.steps++; };
  const before = game.steps;
  frame(2000 / 60);
  frame(3000 / 60);
  assert.equal(game.steps - before, 2, 'only one loop keeps running after a restart');
}

// メニューに戻ったらループは止まる。
{
  const { game, frame, hasPending } = makeGame();
  game.startLoop();
  frame(0);
  game.state = game.menuState;
  frame(1000 / 60);
  assert.equal(hasPending(), false);
}

// 別のタブやアプリに移ったら、CPU戦のプレイ中は自動で中断する（オンライン対戦は除く）。
{
  const fragment = source.slice(source.indexOf("    document.addEventListener('visibilitychange'"),
    source.indexOf('  }\n', source.indexOf("    document.addEventListener('visibilitychange'")));
  const listeners = new Map();
  const document = { hidden: false, addEventListener: (type, cb) => listeners.set(type, cb) };
  const context = vm.createContext({ document });
  for (const [mode, looping, expected] of [['cpu', true, 1], ['cpu', false, 0], ['online', true, 0]]) {
    let pauses = 0, cleared = 0;
    const game = { mode, loopToken: looping ? {} : null, showQuitConfirmation: () => pauses++ };
    context.clearMovementInput = () => cleared++;
    vm.runInContext('(function(){' + fragment + '\n})', context).call(game);
    document.hidden = true;
    listeners.get('visibilitychange')();
    assert.equal(pauses, expected, `${mode} looping=${looping}: auto pause`);
    assert.equal(cleared, 1, 'movement input is always cleared');
    document.hidden = false;
    listeners.get('visibilitychange')();
    assert.equal(pauses, expected, 'returning to the tab does not pause again');
  }
}

console.log('Passed frame-rate independent physics timing, loop stop/restart and auto pause on tab switch.');
