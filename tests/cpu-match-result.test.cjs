// v3.31.68：CPU対戦の試合終了・試合結果画面・難易度選択画面の改善。
// 勝ち負けに合わせた読み上げ、誰が何ゲーム取ったかの表示、今回・前回の難易度へのフォーカスと印、
// 試合結果から戻ったときの操作説明の復元を確かめる。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { engineScript } = require('./helpers/load-engine.cjs');

const html = fs.readFileSync('docs/index.html', 'utf8');
const ORIGINAL_INSTRUCTIONS = html.match(/<div id="play-instructions"[^>]*>\s*([^<]*?)\s*<\/div>/)[1];

const calls = [];
const elements = new Map();
const storage = new Map();
let focused = null;

function element(id, extra = {}) {
  const el = {
    id, hidden: false, textContent: '', dataset: {},
    classList: { add() {}, remove() {}, toggle() {} },
    setAttribute() {}, removeAttribute() {}, addEventListener() {},
    focus() { focused = id; }
  };
  // getter/setter をそのまま引き継ぐ（スプレッド構文では値に変わってしまう）。
  Object.defineProperties(el, Object.getOwnPropertyDescriptors(extra));
  elements.set(id, el);
  return el;
}

// 試合結果のHTMLから難易度ボタンを取り出す、最小限の play-instructions。
const instructions = element('play-instructions', {
  _html: '',
  get innerHTML() { return this._html; },
  set innerHTML(value) { this._html = value; },
  get textContent() { return this._html; },
  set textContent(value) { this._html = value; },
  querySelectorAll(selector) {
    assert.equal(selector, '[data-result-difficulty]');
    return [...this._html.matchAll(/data-result-difficulty="(\w+)"/g)].map(([, difficulty]) => ({
      dataset: { resultDifficulty: difficulty },
      addEventListener() {},
      focus() { focused = `result-${difficulty}`; }
    }));
  }
});

const document = {
  getElementById(id) { return elements.get(id) || element(id); },
  get activeElement() { return null; }
};
const context = vm.createContext({
  document, window: {}, Date, Math, console,
  localStorage: {
    getItem: key => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => storage.set(key, String(value))
  },
  sounds: new Proxy({}, { get: () => () => {} }),
  narrator: { speak: (...args) => calls.push(args), stop() {} }
});
vm.runInContext(fs.readFileSync('docs/js/constants.js', 'utf8').replace(/export \{[^}]+\};/, '') + '\n' +
  fs.readFileSync('docs/js/settings-storage.js', 'utf8').replace(/^export /gm, '') + '\n' +
  engineScript() + '\nglobalThis.Engine = GameEngine;', context);

function game(mode, difficulty, gameScores) {
  const g = Object.create(context.Engine.prototype);
  Object.assign(g, { mode, role: 1, serverRole: 1, difficulty, ball: {}, p1: {}, p2: {},
    scores: { p1: 0, p2: 0 }, gameScores, maxScore: 11, matchGames: 3,
    net: { send() {} }, clearGameplayTasks() {}, scheduleGameplayTask() {}, stopLoop() {} });
  return g;
}

// 1. 勝ち負けで読み上げを変え、最終のゲームカウントも伝える。
calls.length = 0;
game('cpu', 'hard', { p1: 2, p2: 1 }).finishMatch(1);
assert.deepEqual(calls.map(c => c[0]), ['マッチ終了！ 勝者は、プレイヤー です！おめでとうございます！ゲームカウント、あなた 2、CPU 1。']);
calls.length = 0;
game('cpu', 'hard', { p1: 0, p2: 2 }).finishMatch(2);
assert.deepEqual(calls.map(c => c[0]), ['マッチ終了。勝者は、CPU です。ゲームカウント、あなた 0、CPU 2。難易度を選んで、もう一度挑戦できます。']);
assert.doesNotMatch(calls[0][0], /おめでとう/);

// 2. 結果画面は誰が何ゲーム取ったかを書き、「ステージ」ではなく「難易度」と呼ぶ。
const result = instructions.innerHTML;
assert.match(result, /最終ゲームカウント：あなた 0ゲーム、CPU 2ゲーム/);
assert.doesNotMatch(result, /最終スコア \d+ - \d+/);
assert.doesNotMatch(result, /ステージ/);
assert.match(result, /<div id="match-result-next-label" class="match-result-next-label">次の難易度を選択<\/div>/);
assert.match(result, /role="group" aria-labelledby="match-result-next-label"/);

// 3. 今回遊んだ難易度にだけ印を付け、そのボタンにフォーカスする。
assert.equal((result.match(/今回の難易度/g) || []).length, 1);
assert.match(result, /data-result-difficulty="hard">[\s\S]*?<span class="menu-title">難しい \(Hard\)<\/span>\s*<span class="difficulty-badge">今回の難易度<\/span>/);
assert.equal(focused, 'result-hard');
for (const difficulty of ['easy', 'normal']) {
  game('cpu', difficulty, { p1: 2, p2: 0 }).finishMatch(1);
  assert.equal(focused, `result-${difficulty}`);
}

// オンライン対戦の終了時の読み上げと表示は変えない。
calls.length = 0;
game('online', null, { p1: 2, p2: 0 }).finishMatch(1);
assert.deepEqual(calls.map(c => c[0]), ['マッチ終了！ 勝者は、プレイヤー 1 です！おめでとうございます！']);
assert.match(instructions.innerHTML, /最終スコア 2 - 0/);

// 6. 試合結果の表示は、元の操作説明（index.html と同じ文）に戻せる。
game('cpu', 'normal', { p1: 2, p2: 0 }).restorePlayInstructions();
assert.equal(instructions.textContent, ORIGINAL_INSTRUCTIONS);

// 4. 前回選んだ難易度：不正な保存値は無視し、正しい値のボタンにだけ印を付ける。
const g = game('cpu', null, { p1: 0, p2: 0 });
assert.equal(g.getLastDifficulty(), null);
storage.set('stt_last_difficulty', 'impossible');
assert.equal(g.getLastDifficulty(), null);
storage.set('stt_last_difficulty', 'normal');
assert.equal(g.getLastDifficulty(), 'normal');
g.updateLastDifficultyBadges('normal');
assert.deepEqual(['easy', 'normal', 'hard'].map(d => elements.get(`last-difficulty-${d}`).hidden), [true, false, true]);
g.updateLastDifficultyBadges(null);
assert.deepEqual(['easy', 'normal', 'hard'].map(d => elements.get(`last-difficulty-${d}`).hidden), [true, true, true]);

// 難易度選択画面の印は、初期状態では隠し、各ボタンの名前の直後に置く。
for (const [difficulty, title] of [['easy', '簡単 \\(Easy\\)'], ['normal', '普通 \\(Normal\\)'], ['hard', '難しい \\(Hard\\)']]) {
  assert.match(html, new RegExp(`id="btn-diff-${difficulty}"[\\s\\S]*?<span class="menu-title">${title}</span>\\s*` +
    `<span id="last-difficulty-${difficulty}" class="difficulty-badge" hidden>前回選んだ難易度</span>`));
}

// CPU対戦を選んだとき、前回の難易度にフォーカスし、案内でも伝える（ソースで確認）。
const engine = fs.readFileSync('docs/js/game-engine.js', 'utf8');
assert.match(engine, /this\.changeScreen\('difficulty',\s*lastDifficulty \? document\.getElementById\(`btn-diff-\$\{lastDifficulty\}`\) : null\)/);
assert.match(engine, /前回は\$\{this\.difficultyLabel\(lastDifficulty\)\}でした。/);
assert.match(engine, /preferredFocus \|\| this\.screens\[key\]\.querySelector/);
// メニューへ戻るときは試合結果を残さず操作説明に戻す。
assert.match(engine, /quitGame\(\) \{[\s\S]*?this\.restorePlayInstructions\(\);[\s\S]*?\n  \}/);

console.log('Passed CPU match-end speech, game-count result, current/last difficulty focus and badges, and instruction restore.');

// 中断メニューのやり直しボタンのグループも、見えている説明文を名前にする（「ステージ」と呼ばない）。
assert.match(html, /<p id="quit-restart-label">難易度を選んで最初からやり直す<\/p>\s*<div class="quit-confirm-stages" role="group" aria-labelledby="quit-restart-label">/);
assert.doesNotMatch(html, /ステージ/);
