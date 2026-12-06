// Go の WebAssembly（物理計算の一部）を読み込む。wasm_exec.js の後に読み込むこと。
// main.wasm を更新したときは ?v= の識別子も更新する。
const go = new Go();
WebAssembly.instantiateStreaming(fetch("main.wasm?v=3.31.58"), go.importObject).then((result) => {
  go.run(result.instance);
  console.log("Go WebAssembly Loaded Successfully!");
}).catch((err) => {
  console.error("Failed to load Go WebAssembly:", err);
});
