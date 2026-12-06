// v3.31.64：
// A. Windows のコントラスト テーマ（強制カラーモード）でプルダウンの文字が重ならない
// B. ゲームが遊べないとき（ゲーム本体の読み込み失敗・初期化エラー）を画面と読み上げで知らせる
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync('docs/index.html', 'utf8');
const css = fs.readFileSync('docs/styles.css', 'utf8');
const app = fs.readFileSync('docs/app.js', 'utf8');
const server = fs.readFileSync('main_server.go', 'utf8');

// --- A. 強制カラーモードではネイティブのプルダウン表示に戻す ---
const forced = css.match(/@media \(forced-colors: active\) \{[\s\S]*?\n\}/);
assert.ok(forced, 'styles.css handles forced-colors');
assert.match(forced[0], /\.select-value \{ display: none; \}/);
// 本体の文字を透明にする規則（html[data-contrast] ... color: transparent !important）を、同じ強さで後から打ち消す。
assert.match(forced[0], /html\[data-contrast\] \.select-control select \{[^}]*color: CanvasText !important;/);
assert.match(forced[0], /appearance: auto;/);
assert.ok(css.indexOf('color: transparent !important') < forced.index, 'override comes after the transparent rule');

// --- B. 知らせる場所：最初から空のまま置き、隠さない（後から書き込んだ文が確実に通知される） ---
const box = html.match(/<div id="load-error"[^>]*>([^<]*)<\/div>/);
assert.ok(box, 'load-error box exists');
assert.match(box[0], /role="alert"/);
assert.doesNotMatch(box[0], /\shidden|aria-hidden/);
assert.equal(box[1], '');
assert.ok(html.indexOf('id="load-error"') < html.indexOf('id="screen-welcome"'), 'shown above the welcome screen');
assert.match(css, /\.load-error:not\(:empty\) \{/);
assert.doesNotMatch(css, /\.load-error[^{]*\{[^}]*display: none/);

// load-error.js は通常のスクリプトで、モジュールの app.js より前に読み込み、stt.exe にも埋め込まれる。
const loaderTag = html.match(/<script src="js\/load-error\.js\?v=[^"]+"><\/script>/);
assert.ok(loaderTag, 'classic script tag');
assert.ok(html.indexOf(loaderTag[0]) < html.indexOf('src="app.js'), 'loads before app.js');
assert.match(server, /\/\/go:embed[^\n]*docs\/js\/\*\.js/);
// 初期化エラーは title 属性（見えない・読まれない）ではなく、この知らせで伝える。
assert.match(app, /window\.sttShowLoadError\?\.\(error\)/);
assert.doesNotMatch(app, /\.title = '初期化エラー/);

// --- B. 動作：簡易 DOM で load-error.js を実行する ---
function run(gameEngineCreated) {
  const errors = [];
  const listeners = {};
  const boxEl = { textContent: '' };
  const start = { attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };
  const window = { addEventListener: (type, fn) => { listeners[type] = fn; } };
  const context = vm.createContext({
    window, console: { error: (...a) => errors.push(a) },
    document: { getElementById: id => (id === 'load-error' ? boxEl : id === 'btn-enable-audio' ? start : null) },
  });
  vm.runInContext(fs.readFileSync('docs/js/load-error.js', 'utf8'), context);
  if (gameEngineCreated) window.gameEngine = {};
  listeners.load();
  return { boxEl, start, window, errors };
}

// 正常に起動したときは何も出さない。
const ok = run(true);
assert.equal(ok.boxEl.textContent, '');
assert.equal(ok.start.attrs['aria-describedby'], undefined);
assert.equal(ok.errors.length, 0);

// ゲーム本体ができなかったとき（app.js が読めない・初期化エラー）は知らせる。
const failed = run(false);
assert.match(failed.boxEl.textContent, /^ゲームの読み込みに失敗しました。ページを再読み込みしてください。/);
assert.match(failed.boxEl.textContent, /不具合の報告/);
assert.equal(failed.start.attrs['aria-describedby'], 'load-error', 'start button explains why it does nothing');
assert.equal(failed.errors.length, 1);
// 初期化エラーで app.js から先に呼ばれても、同じ文を二重に書き込まない。
const before = failed.boxEl.textContent;
failed.window.sttShowLoadError(new Error('again'));
assert.equal(failed.boxEl.textContent, before);
assert.equal(failed.errors.length, 1);

// main.wasm の読み込み失敗は JS 版で遊べるため、知らせない（wasm-loader.js は呼ばない）。
assert.doesNotMatch(fs.readFileSync('docs/js/wasm-loader.js', 'utf8'), /sttShowLoadError/);

console.log('Passed forced-colors select fallback and visible/announced startup failure notice.');
