const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

// showNetworkError がサーバー／相手由来の文字列をHTMLとして解釈しないことを確認する。
function makeNode(tag) {
  return { tag, children: [], textContentValue: '',
    appendChild(child) { this.children.push(child); return child; },
    set textContent(v) { this.children = []; this.textContentValue = String(v); },
    get textContent() { return this.textContentValue + this.children.map(c => c.text || '').join(''); },
    set innerHTML(_) { throw new Error('innerHTML must not be used'); },
    classList: { add() {}, remove() {} } };
}
const elements = new Map();
for (const id of ['network-error-box', 'network-error-message', 'network-error-countdown', 'waiting-spinner']) {
  elements.set(id, makeNode('div'));
}
const document = {
  getElementById: id => elements.get(id) || null,
  createElement: tag => makeNode(tag),
  createTextNode: text => ({ text }),
};
const context = vm.createContext({ document, Date, setInterval: () => 0, clearInterval() {}, setTimeout() {} });
vm.runInContext(fs.readFileSync('docs/js/constants.js', 'utf8').replace(/export \{[^}]+\};/, '') + '\n' +
  fs.readFileSync('docs/js/game-engine.js', 'utf8').replace(/^import .*;\r?\n/gm, '').replace('export class', 'class') +
  '\nglobalThis.Engine = GameEngine;', context);

const source = fs.readFileSync('docs/js/game-engine.js', 'utf8');
const idMatch = source.match(/showNetworkError\(message[\s\S]*?getElementById\('([^']+)'\)[\s\S]*?getElementById\('([^']+)'\)/);
assert.ok(idMatch, 'showNetworkError element lookup found');

const g = Object.create(context.Engine.prototype);
const payload = '<img src=x onerror=alert(1)>\n2行目';
g.showNetworkError(payload, 5, () => {});
const msgEl = elements.get(idMatch[2]);
const texts = msgEl.children.filter(c => 'text' in c).map(c => c.text);
const brs = msgEl.children.filter(c => c.tag === 'br');
assert.deepEqual(texts, ['<img src=x onerror=alert(1)>', '2行目'], 'message kept as plain text');
assert.equal(brs.length, 1, 'newline rendered as one <br> element');
console.log('network-error-xss: OK');
