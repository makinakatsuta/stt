// v3.31.65：画面のマークアップのアクセシビリティ修正（D・E・G・I）。
const assert = require('node:assert/strict');
const fs = require('node:fs');

const html = fs.readFileSync('docs/index.html', 'utf8');
const rules = fs.readFileSync('docs/js/engine-rules.js', 'utf8');
const css = fs.readFileSync('docs/styles.css', 'utf8');

// D. 試合結果は見出し付きの領域にし、見出しで探し直せるようにする。
assert.match(rules, /<div class="match-result-overlay" role="region" aria-labelledby="match-result-title">/);
assert.match(rules, /<h3 id="match-result-title" class="match-result-title"><span aria-hidden="true">🏆<\/span> 試合終了！<\/h3>/);
assert.match(css, /\.match-result-title \{\n  margin: 0;/, 'heading keeps the previous spacing');

// E. 英語のタイトルは英語として読ませる。
assert.match(html, /<h1 id="page-title" tabindex="-1" lang="en">SOUND TABLE /);

// G. 新しいタブで開くリンクは、そのことを読み上げで伝える。
for (const link of html.match(/<a [^>]*target="_blank"[^>]*>[\s\S]*?<\/a>/g) || []) {
  assert.match(link, /rel="noopener noreferrer"/);
  assert.match(link, /<span class="sr-only">（新しいタブで開きます）<\/span><\/a>$/, link);
}

// I. 読み上げ対象外のスコアボードに、意味のない role や名前を残さない。
const scoreboard = html.match(/<div class="scoreboard"[^>]*>/)[0];
assert.equal(scoreboard, '<div class="scoreboard" aria-hidden="true">');
assert.doesNotMatch(html, /role="timer"/);

console.log('Passed result heading/region, English title language, new-tab notice and cleaned scoreboard markup.');
