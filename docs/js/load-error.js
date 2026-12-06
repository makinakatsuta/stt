// ゲームが遊べない状態（ゲーム本体の読み込み失敗・初期化エラー）になったことを、
// 画面の表示とスクリーンリーダーの通知（role="alert"）で知らせる。
// app.js より前に、通常のスクリプトとして読み込むこと（モジュールが読めなくても動くように）。
// main.wasm の読み込み失敗は JS 版の物理計算で遊べるため、ここでは知らせない。
(() => {
  const MESSAGE = 'ゲームの読み込みに失敗しました。ページを再読み込みしてください。'
    + '直らない場合は、別のブラウザで開くか、ページ下部の「不具合の報告」からお知らせください。';

  const show = (detail) => {
    const box = document.getElementById('load-error');
    if (!box || box.textContent) return; // 1回だけ知らせる
    box.textContent = MESSAGE;
    // 押しても始まらない「ゲームを開始する」ボタンにも理由を結びつける。
    const start = document.getElementById('btn-enable-audio');
    if (start) start.setAttribute('aria-describedby', 'load-error');
    if (detail) console.error('STT startup failed:', detail);
  };
  window.sttShowLoadError = show;

  // app.js（モジュール）は load イベントより前に実行される。
  // load の時点でゲーム本体ができていなければ、読み込みか初期化に失敗している。
  window.addEventListener('load', () => {
    if (!window.gameEngine) show('GameEngine was not created');
  });
})();
