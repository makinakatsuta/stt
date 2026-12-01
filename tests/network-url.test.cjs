// 部屋IDに日本語や記号（& = # など）を入れても、WebSocket の URL が壊れないことを確かめる。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('docs/js/network-system.js', 'utf8').replace(/^export class /m, 'class ');
const opened = [];
const context = vm.createContext({
  console: { log() {}, warn() {}, error() {} },
  window: { location: { protocol: 'http:', host: 'localhost:8080' } },
  WebSocket: function (url) { opened.push(url); },
  setInterval: () => 0, clearInterval() {}, Date, Math,
});
vm.runInContext(source + '\nthis.NetworkSystem = NetworkSystem;', context);

for (const room of ['たなか', 'a&id=sv-hijack', 'x#y', 'lobby']) {
  const net = new context.NetworkSystem(() => {});
  net.connect(room, '');
  const url = new URL(opened.at(-1));
  assert.equal(url.searchParams.get('room'), room, `room ${room} survives the URL`);
  assert.equal(url.searchParams.getAll('id').length, 1, 'room ID cannot add another id parameter');
  assert.equal(url.searchParams.get('id'), net.clientId);
}
console.log('Passed WebSocket URL encoding for room and client IDs.');
