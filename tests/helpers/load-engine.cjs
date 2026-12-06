// ゲームエンジンは docs/js/ の複数ファイルに分かれている。
// テストでは全ファイルを1つのスクリプトにつなげ、node:vm で読み込む。
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');

// 読み込み順：調整値 → 機能ごとのメソッド群 → 本体（最後にメソッド群を GameEngine に組み込む）
const ENGINE_FILES = [
  'engine-tuning.js',
  'engine-network.js',
  'engine-rules.js',
  'engine-physics.js',
  'engine-render.js',
  'engine-motion.js',
  'engine-settings.js',
  'engine-input.js',
  'engine-menus.js',
  'game-engine.js',
];

const defaultRead = file => fs.readFileSync(path.join(ROOT, file), 'utf8');

// 全ファイルの原文をつなげたもの。本文の文字列を調べるテストで使う。
// read を差し替えると、別の版（git の HEAD など）を読み込める。存在しないファイルは飛ばす。
function engineSource(read = defaultRead) {
  return ENGINE_FILES.map(file => {
    try {
      return read('docs/js/' + file);
    } catch {
      return '';
    }
  }).join('\n');
}

// vm で実行できる形にしたもの（import と export を取り除く）。
function engineScript(read = defaultRead) {
  return engineSource(read)
    .replace(/^import .*;\r?\n/gm, '')
    .replace(/^export \{[^}]+\};\r?$/gm, '')
    .replace(/^export class /gm, 'class ');
}

module.exports = { ENGINE_FILES, engineSource, engineScript };
