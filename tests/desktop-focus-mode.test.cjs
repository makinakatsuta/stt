// v3.31.62：PC では試合開始・再開時にプレイ操作の領域（role="application"）へフォーカスを移し、
// NVDA を自動でフォーカスモードにする。タッチ端末では従来どおりフォーカスを動かさない。
const assert = require('node:assert/strict');
const { engineSource } = require('./helpers/load-engine.cjs');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync('docs/index.html', 'utf8');
const css = fs.readFileSync('docs/styles.css', 'utf8');
const source = engineSource();

// --- マークアップ：Tab順序には入れず、スクリプトからだけフォーカスできる ---
const areaTag = html.match(/<div[^>]*id="game-input-area"[^>]*>/)[0];
assert.match(areaTag, /role="application"/);
assert.match(areaTag, /aria-label="プレイ操作"/);
assert.match(areaTag, /tabindex="-1"/);
assert.equal((html.match(/role="application"/g) || []).length, 1);
assert.match(css, /#game-input-area:focus \{ outline: none; \}/);

// --- 端末ごとの動作 ---
let pointerQuery = null;
const log = [];
const area = { id: 'game-input-area', closest: () => null,
  focus(options) { log.push(['focus', JSON.parse(JSON.stringify(options))]); context.document.activeElement = area; } };
const serveButton = { id: 'btn-serve-1', hidden: false, disabled: false,
  blur() { log.push(['blur']); context.document.activeElement = context.document.body; } };
const body = { closest: () => null };
const context = vm.createContext({
  document: { body, activeElement: body,
    getElementById: id => (id === 'game-input-area' ? area : id.startsWith('btn-serve-') ? serveButton
      : { hidden: false, classList: { add() {}, remove() {}, contains: () => false } }) },
  window: {},
});
vm.runInContext(fs.readFileSync('docs/js/constants.js', 'utf8').replace(/export \{[^}]+\};/, ''), context);
function method(name, end) {
  const start = source.indexOf('  ' + name + '(');
  return vm.runInContext('({' + source.slice(start, source.indexOf(end, start)) + '})', context)[name];
}
const releaseFocusToGame = method('releaseFocusToGame', '\n  /**');
const setDesktop = desktop => {
  context.matchMedia = query => { pointerQuery = query; return { matches: desktop }; };
};

// PC：マウスやタッチパッドが主な入力なら、プレイ操作の領域へフォーカスする（スクロールはしない）。
setDesktop(true);
context.document.activeElement = serveButton;
releaseFocusToGame.call({});
assert.equal(pointerQuery, '(hover: hover) and (pointer: fine)');
assert.deepEqual(log, [['focus', { preventScroll: true }]]);
assert.equal(context.document.activeElement, area);
// すでに領域にあるときはフォーカスし直さない（「プレイ操作 アプリケーション」を繰り返し読ませない）。
releaseFocusToGame.call({});
assert.equal(log.length, 1);

// タッチ端末：フォーカスを移さず、直前の部品のフォーカスを外すだけ（v3.31.44 の方針を維持）。
log.length = 0;
setDesktop(false);
context.document.activeElement = serveButton;
releaseFocusToGame.call({});
assert.deepEqual(log, [['blur']]);
// matchMedia のない環境もタッチ端末と同じ扱い。
log.length = 0;
delete context.matchMedia;
context.document.activeElement = serveButton;
releaseFocusToGame.call({});
assert.deepEqual(log, [['blur']]);

// --- 呼び出し元：試合開始（画面切り替え）・再開・サーブボタンが消えるとき ---
const changeScreen = method('changeScreen', '\n  openHelp(');
const resume = method('resumeGameplay', '\n  /**');
const updateServeSelectionUI = method('updateServeSelectionUI', '\n  handleServeSelectionKey(');
setDesktop(true);
const hiddenScreen = { classList: { remove() {}, add() {} } };

log.length = 0;
context.document.activeElement = body;
changeScreen.call({ screens: { play: hiddenScreen, menu: hiddenScreen }, setGameplayChromeHidden() {},
  updateActionButton() {}, releaseFocusToGame }, 'play');
assert.deepEqual(log, [['focus', { preventScroll: true }]], 'match start moves focus into the play area on PC');

log.length = 0;
context.narrator = { speak() {} };
context.sounds = {};
context.document.activeElement = { blur() { log.push(['blur-pause']); } };
resume.call({ isGameplayPaused: true, gameplayPausedAt: 0, state: context.STATE_PRE_SERVE_READY ?? 'PRE_SERVE_READY',
  stateStartTime: 0, gameStartTime: 0, ball: {}, startLoop() {}, resumeGameplayTasks() {}, releaseFocusToGame });
assert.deepEqual(log, [['focus', { preventScroll: true }]], 'resume returns focus to the play area on PC');

log.length = 0;
context.document.activeElement = serveButton;
updateServeSelectionUI.call({ state: 'PRE_SERVE_READY', isMyTurnToServe: () => true, selectedServeType: 1,
  releaseFocusToGame });
assert.deepEqual(log, [['focus', { preventScroll: true }]], 'a disappearing serve button hands focus to the play area');

// 中断メニューを開くときは従来どおり「再開」ボタンへ移す（領域には移さない）。
const pauseSource = source.slice(source.indexOf('  showQuitConfirmation('), source.indexOf('\n  /**', source.indexOf('  showQuitConfirmation(')));
assert.match(pauseSource, /getElementById\('btn-cancel-quit'\)\.focus\(\)/);
assert.doesNotMatch(pauseSource, /releaseFocusToGame/);

console.log('Passed PC-only play-area focus for NVDA focus mode, unchanged touch behavior and caller wiring.');
