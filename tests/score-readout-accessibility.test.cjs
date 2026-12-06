// v3.31.61 のアクセシビリティ改善の回帰テスト。
// 1. Sキーと中断メニューで得点・ゲームカウント・サーブ権を確認できる
// 3. OS の「動きを減らす」設定でアニメーションを止める
// 5. 装飾の絵文字をスクリーンリーダーに読ませない
const assert = require('node:assert/strict');
const { engineSource, engineScript } = require('./helpers/load-engine.cjs');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync('docs/index.html', 'utf8');
const css = fs.readFileSync('docs/styles.css', 'utf8');
const source = engineSource();
const spoken = [];
const documentListeners = new Map();
const elements = new Map();
const element = id => {
  if (!elements.has(id)) elements.set(id, { id, textContent: '', classList: { add() {}, remove() {}, contains: () => false }, focus() {} });
  return elements.get(id);
};
const context = vm.createContext({
  document: { getElementById: element, addEventListener: (type, fn) => documentListeners.set(type, fn) },
  window: {}, Date, Math, console,
  sounds: new Proxy({}, { get: () => () => {} }),
  narrator: { speak: (text, isReferee) => spoken.push({ text, isReferee }) },
});
vm.runInContext(fs.readFileSync('docs/js/constants.js', 'utf8').replace(/export \{[^}]+\};/, '') + '\n' +
  engineScript() + '\nglobalThis.Engine = GameEngine;', context);
vm.runInContext(source.match(/    const isControl = .*;/)[0], context);

function game(props = {}) {
  const g = Object.create(context.Engine.prototype);
  return Object.assign(g, { mode: 'cpu', role: 1, serverRole: 1, matchOver: false, keys: {},
    scores: { p1: 0, p2: 0 }, gameScores: { p1: 0, p2: 0 }, ...props });
}

// --- 1. 得点のまとめ文 ---
assert.equal(game({ scores: { p1: 7, p2: 5 }, gameScores: { p1: 1, p2: 0 } }).getScoreSummary(),
  '得点、あなた 7、CPU 5。ゲームカウント、あなた 1、CPU 0。サーブはあなたです。');
assert.equal(game({ serverRole: 2, scores: { p1: 3, p2: 9 } }).getScoreSummary(),
  '得点、あなた 3、CPU 9。ゲームカウント、あなた 0、CPU 0。サーブはCPUです。');
// オンラインのP2では、自分の得点（p2）を先に読む。
assert.equal(game({ mode: 'online', role: 2, serverRole: 1, scores: { p1: 4, p2: 6 }, gameScores: { p1: 0, p2: 1 } }).getScoreSummary(),
  '得点、あなた 6、相手 4。ゲームカウント、あなた 1、相手 0。サーブは対戦相手です。');
assert.equal(game({ matchOver: true, gameScores: { p1: 2, p2: 1 } }).getScoreSummary(),
  '試合終了。ゲームカウント、あなた 2、CPU 1。');

// --- 1. Sキーで読み上げ（ゲーム進行には影響しない） ---
const keyStart = source.indexOf("    document.addEventListener('keydown'");
const bindKeyboard = vm.runInContext('(function(){' + source.slice(keyStart,
  source.indexOf('    // ウィンドウ切り替え', keyStart)) + '\n})', context);
let actions = 0;
const play = { classList: { contains: () => false } };
const help = { classList: { contains: () => true } };
const g = game({ state: context.STATE_RALLY ?? vm.runInContext('STATE_RALLY', context),
  screens: { play, help }, scores: { p1: 2, p2: 1 }, handleActionInput: () => actions++ });
bindKeyboard.call(g);
const court = { closest: () => null };
const input = { closest: sel => (sel.includes('input') ? input : null) };
const key = (props, target = court) => ({ target, prevented: false, preventDefault() { this.prevented = true; }, ...props });

let e = key({ code: 'KeyS', key: 's' });
documentListeners.get('keydown')(e);
assert.equal(e.prevented, true);
assert.equal(spoken.length, 1);
assert.match(spoken[0].text, /^得点、あなた 2、CPU 1。/);
assert.equal(spoken[0].isReferee, false, 'do not overwrite the visual referee call');
assert.equal(actions, 0, 'S never swings or serves');
assert.equal(g.keys.KeyS, undefined, 'S is not recorded as a movement key');
// 日本語入力中（key が Process）でも code で判定する。
documentListeners.get('keydown')(key({ code: 'KeyS', key: 'Process' }));
assert.equal(spoken.length, 2);
// 押しっぱなし・修飾キー付き・入力欄では読み上げない。
documentListeners.get('keydown')(key({ code: 'KeyS', key: 's', repeat: true }));
documentListeners.get('keydown')(key({ code: 'KeyS', key: 's', ctrlKey: true }));
documentListeners.get('keydown')(key({ code: 'KeyS', key: 's' }, input));
assert.equal(spoken.length, 2);
// プレイ画面以外では反応しない。
play.classList.contains = () => true;
documentListeners.get('keydown')(key({ code: 'KeyS', key: 's' }));
assert.equal(spoken.length, 2);

// --- 1. 中断メニューで得点を表示・読み上げ ---
assert.match(html, /<p id="quit-confirm-score" class="quit-confirm-score"><\/p>/);
const pause = vm.runInContext('GameEngine.prototype.showQuitConfirmation', context);
const pg = game({ screens: { play: { classList: { contains: () => false } } }, scores: { p1: 5, p2: 5 },
  pauseGameplayTasks() {}, stopLoop() {} });
pause.call(pg);
assert.equal(element('quit-confirm-score').textContent, pg.getScoreSummary());
assert.ok(spoken.at(-1).text.startsWith('プレイを停止しました。得点、あなた 5、CPU 5。'));
assert.match(html, /<strong>Sキー・得点ボタン<\/strong>/, 'help lists the S key');

// --- 3. 動きを減らす ---
const reduced = css.match(/@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\n\}/);
assert.ok(reduced, 'styles.css honours prefers-reduced-motion');
assert.match(reduced[0], /animation-iteration-count: 1 !important/);
assert.match(reduced[0], /transition-duration: 0\.01ms !important/);

// --- 5. 装飾の絵文字はすべて aria-hidden ---
// © ® ™ は文字として読ませてよい記号なので除外する。
const emoji = /(?![©®™])\p{Extended_Pictographic}/u;
for (const [name, text] of [['index.html', html], ['engine-rules.js', fs.readFileSync('docs/js/engine-rules.js', 'utf8')]]) {
  const markup = text.replace(/<!--[\s\S]*?-->/g, '').replace(/^\s*\/\/.*$/gm, '');
  // aria-hidden の要素の中身を取り除いた後に、絵文字が残っていないこと。
  const visible = markup.replace(/<span[^>]*aria-hidden="true"[^>]*>[^<]*<\/span>/g, '');
  const leftovers = visible.split('\n').filter(line => emoji.test(line) && /[<>]/.test(line));
  assert.deepEqual(leftovers, [], `${name}: emoji outside aria-hidden`);
}

console.log('Passed score readout (S key / pause menu), reduced motion and hidden decorative emoji.');
