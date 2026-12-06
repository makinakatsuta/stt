// v3.31.64：プレイ画面の「得点」ボタン（スマホで中断メニューを開かずに得点を聞く）。
const assert = require('node:assert/strict');
const { engineSource } = require('./helpers/load-engine.cjs');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync('docs/index.html', 'utf8');
const css = fs.readFileSync('docs/styles.css', 'utf8');
const source = engineSource();

// --- マークアップ：名前のはっきりしたネイティブのボタン。S キーと同じ機能であることも伝える ---
const tag = html.match(/<button[^>]*id="btn-score"[^>]*>([^<]*)<\/button>/);
assert.ok(tag, 'score button exists');
assert.equal(tag[1], '得点');
assert.match(tag[0], /type="button"/);
assert.match(tag[0], /aria-keyshortcuts="S"/);
assert.doesNotMatch(tag[0], /hidden|disabled|aria-hidden/);
// プレイ操作の領域（role="application"）の中にあり、中断メニューの前に並ぶ。
const area = html.slice(html.indexOf('id="game-input-area"'), html.indexOf('id="game-action-hint"'));
assert.ok(area.includes('id="btn-score"'), 'inside the play area, so NVDA stays in focus mode');
assert.ok(area.indexOf('id="btn-score"') < area.indexOf('id="btn-quit-game"'), 'before the pause button');
assert.match(area, /<div class="play-buttons">\s*<button[^>]*id="btn-score"[\s\S]*?id="btn-quit-game"[\s\S]*?<\/div>/);
// スマホの配置：2つのボタンをまとめて状況表示の行の右端へ。200%の狭い画面では次の行へ。
assert.match(css, /#screen-play \.play-buttons \{\n    grid-column: 2;\n    grid-row: 2;/);
assert.match(css, /#screen-play \.play-buttons \.btn \{\n    width: auto;\n    min-width: 44px;\n    min-height: 44px;/);
assert.match(css, /html\[data-text-size="largest"\] #screen-play \.play-buttons \{ grid-column: 1; grid-row: 3; \}/);
// ヘルプの説明も更新されている。
assert.match(html, /<strong>Sキー・得点ボタン<\/strong>/);
assert.match(html, /プレイ中の操作ボタンは「得点」と「中断メニュー」だけです。/);

// --- 動作 ---
const spoken = [];
let listener = null;
let released = 0;
const button = { addEventListener: (type, fn) => { assert.equal(type, 'click'); listener = fn; } };
const context = vm.createContext({
  document: { getElementById: id => (id === 'btn-score' ? button : null) },
  narrator: { speak: (text, isReferee) => spoken.push({ text, isReferee }) },
});
const start = source.indexOf('    const btnScore =');
const fragment = source.slice(start, source.indexOf('    // 8. ゲームプレイ中断', start));
const game = { isGameplayPaused: false, getScoreSummary: () => '得点、あなた 3、CPU 2。',
  releaseFocusToGame: () => released++ };
vm.runInContext('(function(){' + fragment + '\n})', context).call(game);
assert.ok(listener, 'click handler is attached');

// 指・マウスで押したとき（detail 1）：読み上げて、次の Space やタップが打球になるようフォーカスを戻す。
listener({ detail: 1 });
assert.deepEqual(spoken.map(s => s.text), ['得点、あなた 3、CPU 2。']);
assert.equal(spoken[0].isReferee, false, 'do not overwrite the visual referee call');
assert.equal(released, 1);
// キーボード・支援技術での操作（detail 0）：読み上げるが、フォーカスはボタンにとどめる。
listener({ detail: 0 });
assert.equal(spoken.length, 2);
assert.equal(released, 1);
// 中断中は何もしない（中断メニューが得点を案内する）。
game.isGameplayPaused = true;
listener({ detail: 1 });
assert.equal(spoken.length, 2);
assert.equal(released, 1);

// ボタンへのタップ・クリックは、ゲーム画面のタップ（打球）として扱わない。
const isControlSource = source.match(/    const isControl = .*;/)[0];
assert.match(isControlSource, /closest\?\.\('button,/);

console.log('Passed score button markup, mobile placement, readout and focus handling without triggering a swing.');
