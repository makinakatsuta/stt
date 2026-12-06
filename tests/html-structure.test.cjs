// v3.31.63：index.html の整理（構造だけを書き、見た目は CSS、処理は JS に置く）の回帰テスト。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync('docs/index.html', 'utf8');
const css = fs.readFileSync('docs/styles.css', 'utf8');
const server = fs.readFileSync('main_server.go', 'utf8');

// --- 埋め込みスクリプトと style 属性がない ---
assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/, 'no inline <script> blocks');
assert.doesNotMatch(html, /\sstyle="/, 'no style attributes');

// --- WASM の読み込みは外部ファイル。wasm_exec.js の後に読み、stt.exe にも埋め込まれる ---
const wasmExec = html.indexOf('src="wasm_exec.js');
const wasmLoader = html.indexOf('src="js/wasm-loader.js?v=');
assert.ok(wasmExec > 0 && wasmLoader > wasmExec, 'wasm-loader.js loads after wasm_exec.js');
const loader = fs.readFileSync('docs/js/wasm-loader.js', 'utf8');
assert.match(loader, /new Go\(\)/);
assert.match(loader, /instantiateStreaming\(fetch\("main\.wasm\?v=/);
assert.match(server, /\/\/go:embed[^\n]*docs\/js\/\*\.js/);

// --- 以前の style 属性と同じ見た目を CSS で指定している ---
assert.match(css, /\.play-controls \{\n  display: flex;\n  gap: 15px;\n  justify-content: center;\n  flex-wrap: wrap;/);
assert.match(css, /\.player-1 \.game-count \{ color: var\(--color-accent\); \}/);
assert.match(css, /\.player-2 \.game-count \{ color: var\(--color-accent-alt\); \}/);
assert.match(css, /--color-accent: #00f0ff;/);
assert.match(css, /--color-accent-alt: #ff007f;/);

// --- 選択肢の文言は option だけに書き、見た目用の表示は display-settings.js が作る ---
const controls = [...html.matchAll(/<div class="select-control">([\s\S]*?)<span class="select-value" aria-hidden="true">([\s\S]*?)<\/span>\s*<\/div>/g)];
assert.equal(controls.length, 4, 'four custom select controls');
for (const [, , mirror] of controls) assert.equal(mirror.trim(), '', 'mirror text is not duplicated in HTML');

// 簡易 DOM で display-settings.js を実行し、option と同じ順・同じ文言の span ができることを確かめる。
const made = [];
const fakeControls = controls.map(([, selectHtml]) => {
  const options = [...selectHtml.matchAll(/<option value="[^"]*">([^<]*)<\/option>/g)].map(m => ({ textContent: m[1] }));
  const mirror = { children: [], replaceChildren(...nodes) { this.children = nodes; } };
  made.push({ options, mirror });
  return { querySelector: sel => (sel === 'select' ? { options } : sel === '.select-value' ? mirror : null) };
});
let ready = null;
const context = vm.createContext({
  localStorage: { getItem: () => null, setItem() {} },
  document: {
    documentElement: { dataset: {} },
    createElement: () => ({ textContent: '' }),
    querySelectorAll: sel => (sel === '.select-control' ? fakeControls : []),
    getElementById: () => null,
    addEventListener: (type, fn) => { if (type === 'DOMContentLoaded') ready = fn; },
  },
});
vm.runInContext(fs.readFileSync('docs/js/display-settings.js', 'utf8'), context);
assert.ok(context.document.documentElement.dataset.contrast, 'data-contrast is set by the same script');
ready();
for (const { options, mirror } of made) {
  assert.ok(options.length >= 2 && options.length <= 4, 'CSS shows up to 4 options');
  assert.deepEqual(mirror.children.map(s => s.textContent), options.map(o => o.textContent));
}
assert.deepEqual(made[0].mirror.children.map(s => s.textContent),
  ['標準（ダークカラー）', '黒背景・白文字', '白背景・黒文字（白黒反転）', '黒背景・黄色文字']);

console.log('Passed index.html cleanup: no inline scripts/styles, external WASM loader, generated select mirrors.');
