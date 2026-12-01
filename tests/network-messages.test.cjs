// オンライン対戦の通信イベント処理の回帰テスト。
// - サーバーのエラー後に届く切断で、エラーの説明が上書きされたり終了処理が二重に走ったりしない
// - エラーのカウントダウンや試合開始の予約は、メニューに戻ったら止まる
// - 相手の接続が切れて再接続を待っている間も、読み上げで状況を伝える
// - 閉じた古い WebSocket のイベントは、今の接続の切断として扱わない
// - 通信が切れたら自動で再接続し、その間は試合を止め、戻ったらホストの状態に合わせてサーブからやり直す
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { engineScript } = require('./helpers/load-engine.cjs');

// --- 時間を手で進められるタイマー ---
function makeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  const add = (fn, ms, repeat) => {
    const id = nextId++;
    timers.set(id, { fn, at: now + ms, ms, repeat });
    return id;
  };
  const clear = id => { timers.delete(id); };
  return {
    setTimeout: (fn, ms) => add(fn, ms, false),
    setInterval: (fn, ms) => add(fn, ms, true),
    clearTimeout: clear,
    clearInterval: clear,
    active: () => timers.size,
    advance(ms) {
      const end = now + ms;
      for (;;) {
        let next = null;
        for (const [id, t] of timers) if (t.at <= end && (!next || t.at < next[1].at)) next = [id, t];
        if (!next) break;
        const [id, t] = next;
        now = t.at;
        if (t.repeat) t.at += t.ms; else timers.delete(id);
        t.fn();
      }
      now = end;
    },
  };
}

function makeNode() {
  const classes = new Set();
  return {
    children: [], textContentValue: '',
    appendChild(child) { this.children.push(child); return child; },
    set textContent(v) { this.children = []; this.textContentValue = String(v); },
    get textContent() { return this.textContentValue + this.children.map(c => c.text || '').join(''); },
    classList: { add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c) },
  };
}

function setup() {
  const clock = makeClock();
  const spoken = [];
  const elements = new Map();
  for (const id of ['network-error-box', 'network-error-message', 'network-error-countdown', 'waiting-spinner']) {
    elements.set(id, makeNode());
  }
  const document = {
    getElementById: id => elements.get(id) || null,
    createElement: tag => ({ tag }),
    createTextNode: text => ({ text }),
  };
  const narrator = { speak: (text, interrupt) => spoken.push({ text, interrupt }), stop() {} };
  const context = vm.createContext({
    document, Date, narrator, console: { log() {}, warn() {}, error: console.error },
    sounds: new Proxy({}, { get: () => () => {} }),
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval, clearInterval: clock.clearInterval,
  });
  vm.runInContext(fs.readFileSync('docs/js/constants.js', 'utf8').replace(/export \{[^}]+\};/, '') + '\n' +
    engineScript() + '\nglobalThis.Engine = GameEngine; globalThis.STATES = { STATE_WAITING_OPPONENT, STATE_MENU };', context);

  const game = Object.create(context.Engine.prototype);
  game.net = { disconnectHandled: false, disconnect() {} };
  game.state = context.STATES.STATE_WAITING_OPPONENT;
  game.quitCount = 0;
  game.matchStarts = 0;
  // メニューに戻る処理は、本物と同じくカウントダウンと予約を止め、状態をメニューにする。
  game.quitGame = function () {
    this.quitCount++;
    this.clearNetworkError();
    this.state = context.STATES.STATE_MENU;
  };
  game.startNewMatch = function () { this.matchStarts++; };
  const message = () => elements.get('network-error-message').textContent;
  return { game, clock, spoken, message, context };
}

// 1. 満員エラーの直後にサーバーが接続を閉じても、説明は上書きされず、終了処理は1回だけ。
for (const [serverText, expected] of [
  ['Room is full', 'このルームはすでに満員です'],
  ['Server is busy', 'ルーム数が上限に達しています'],
]) {
  const { game, clock, spoken, message } = setup();
  game.handleNetworkMessage({ type: 'error', payload: { message: serverText } });
  game.handleNetworkDisconnect(); // サーバーが閉じた接続の onclose
  game.handleNetworkError();      // 環境によっては onerror も届く
  assert.ok(message().includes(expected), `${serverText}: localized message kept (got ${message()})`);
  assert.equal(spoken.length, 1, `${serverText}: spoken once, not overwritten by disconnect`);
  assert.ok(spoken[0].text.includes(expected.replace(/\n/g, '')), `${serverText}: spoken in Japanese`);
  assert.equal(clock.active(), 1, `${serverText}: only one countdown runs`);
  clock.advance(10000);
  assert.equal(game.quitCount, 1, `${serverText}: quitGame called exactly once`);
}

// 2. エラー表示が2回出ても、カウントダウンは1つだけ動く。
{
  const { game, clock } = setup();
  game.showNetworkError('1回目', 5, () => game.quitGame());
  game.showNetworkError('2回目', 5, () => game.quitGame());
  assert.equal(clock.active(), 1, 'previous countdown replaced');
  clock.advance(10000);
  assert.equal(game.quitCount, 1, 'only the latest countdown completes');
}

// 3. カウントダウン中にメニューへ戻ったら、後から quitGame() が呼ばれない。
{
  const { game, clock } = setup();
  game.handleNetworkDisconnect();
  assert.equal(clock.active(), 1, 'disconnect countdown started');
  game.clearNetworkError(); // マッチングキャンセル・quitGame() から呼ばれる
  assert.equal(clock.active(), 0, 'countdown stopped');
  clock.advance(10000);
  assert.equal(game.quitCount, 0, 'no late quitGame after returning to menu');
}

// 4. 相手が揃った直後にキャンセルしたら、試合は始まらない。キャンセルしなければ始まる。
{
  const { game, clock } = setup();
  game.handleNetworkMessage({ type: 'opponent_joined', payload: {} });
  game.clearNetworkError();
  clock.advance(5000);
  assert.equal(game.matchStarts, 0, 'cancelled match does not start');

  game.handleNetworkMessage({ type: 'opponent_joined', payload: {} });
  clock.advance(2000);
  assert.equal(game.matchStarts, 1, 'match starts 2 seconds after opponent joined');
}

// 5. 相手の退出後の終了は1回だけ。先にメニューへ戻っていれば呼ばれない。
{
  const { game, clock } = setup();
  game.handleNetworkMessage({ type: 'opponent_left', payload: {} });
  clock.advance(3000);
  assert.equal(game.quitCount, 1, 'quit after opponent left');

  const second = setup();
  second.game.handleNetworkMessage({ type: 'opponent_left', payload: {} });
  second.game.clearNetworkError();
  second.clock.advance(5000);
  assert.equal(second.game.quitCount, 0, 'no late quit after returning to menu');
}

// 6. 相手の再接続待ちと再接続を読み上げる。
{
  const { game, spoken } = setup();
  game.handleNetworkMessage({ type: 'opponent_disconnected', payload: { message: 'Opponent disconnected', countdown: 5 } });
  assert.equal(spoken.at(-1).text, '対戦相手の接続が切れました。5秒間、再接続を待ちます。');
  game.handleNetworkMessage({ type: 'opponent_disconnected', payload: { countdown: '<b>x</b>' } });
  assert.equal(spoken.at(-1).text, '対戦相手の接続が切れました。再接続を待ちます。', 'invalid countdown is not read out');
  game.handleNetworkMessage({ type: 'opponent_reconnected', payload: {} });
  assert.equal(spoken.at(-1).text, '対戦相手が再接続しました。');
}

// --- 再接続中の試合の止め方と、合わせ直し（resync） ---
// role 1 はホスト（得点を決める側）、role 2 はレシーバー側。
function setupMatch(role, stateName = 'STATE_RALLY') {
  const env = setup();
  const { game, context } = env;
  const S = name => vm.runInContext(name, context);
  Object.assign(game, {
    mode: 'online', role, state: S(stateName), serverRole: 1,
    scores: { p1: 3, p2: 2 }, gameScores: { p1: 1, p2: 0 },
    ball: { active: true, x: 400, y: 250, vx: 2, vy: 3 },
    p1: { x: 350 }, p2: { x: 350 },
    matchOver: false, matchWinner: 0, onlineSuspended: false,
    pendingSwingUntil: 0, intervalSkipCallback: null,
  });
  const sent = [];
  const calls = [];
  game.net.send = (type, payload) => sent.push({ type, payload });
  game.updateActionButton = () => {};
  game.updateScoreboard = () => {};
  game.updateServerDisplay = () => {};
  game.prepareServeSequence = function () {
    calls.push('prepare');
    this.clearGameplayTasks();
    this.state = S('STATE_SERVE_SELECT');
  };
  game.finishMatch = function (winner) {
    calls.push(`finish:${winner}`);
    this.matchOver = true;
    this.matchWinner = winner;
  };
  game.awardPointTo = winner => calls.push(`award:${winner}`);
  return { ...env, S, sent, calls };
}

// 8. 相手の接続が切れたら、ラリー中のボールを止め、遅れて届いた得点・打球は反映しない。
{
  const { game, S, calls } = setupMatch(2);
  game.handleNetworkMessage({ type: 'opponent_disconnected', payload: { countdown: 15 } });
  assert.equal(game.state, 'NETWORK_SUSPENDED', 'play suspended');
  assert.equal(game.ball.active, false, 'ball stopped');
  assert.equal(game.onlineSuspended, true);
  game.handleOpponentAction({ actionType: 'point', winner: 1, reason: 'miss', score1: 4, score2: 2 });
  game.handleOpponentAction({ actionType: 'ball_hit', x: 1, y: 2, vx: 3, vy: 4 });
  assert.deepEqual(calls, [], 'late point is not applied while suspended');
  assert.equal(game.scores.p1, 3, 'score unchanged until resync');
  game.handleOpponentAction({ actionType: 'paddle', x: 300 });
  assert.equal(game.p1.x, 300, 'paddle position still follows');
  assert.notEqual(game.state, S('STATE_RALLY'));
}

// 9. ホストは相手が戻ったら、自分の点数・ゲーム数・サーブ権を送り、サーブからやり直す。
{
  const { game, sent, calls, spoken } = setupMatch(1);
  game.handleNetworkMessage({ type: 'opponent_disconnected', payload: { countdown: 15 } });
  game.handleNetworkMessage({ type: 'opponent_reconnected', payload: {} });
  assert.deepEqual(JSON.parse(JSON.stringify(sent.map(m => m.payload))), [{
    actionType: 'resync', score1: 3, score2: 2, games1: 1, games2: 0, serverRole: 1, matchWinner: 0,
  }]);
  assert.deepEqual(calls, ['prepare'], 'host restarts from the serve');
  assert.equal(game.onlineSuspended, false);
  assert.match(spoken.at(-1).text, /スコア 3 対 2 から、サーブをやり直します/);
}

// 10. 得点が決まった後の休み時間に切れたら、ホストはその後の処理（サーブ権の交替など）を済ませてから送る。
{
  const { game, sent, calls } = setupMatch(1, 'STATE_POINT_WON');
  game.intervalSkipCallback = () => {
    calls.push('interval');
    game.serverRole = 2;            // サーブ権の交替
    game.prepareServeSequence();
  };
  game.handleConnectionLost();      // ホスト自身の通信が切れた
  assert.equal(game.onlineSuspended, true);
  game.handleReconnected();
  assert.deepEqual(calls, ['interval', 'prepare'], 'pending point result applied once, no double prepare');
  assert.equal(sent.at(-1).payload.serverRole, 2, 'resync carries the updated serve turn');
}

// 11. ホストが試合終了を決めた後なら、相手にも試合終了を伝える。
{
  const { game, sent, calls } = setupMatch(1, 'STATE_POINT_WON');
  game.intervalSkipCallback = () => game.finishMatch(1);
  game.handleNetworkMessage({ type: 'opponent_disconnected', payload: {} });
  game.handleNetworkMessage({ type: 'opponent_reconnected', payload: {} });
  assert.deepEqual(calls, ['finish:1'], 'no serve after the match ended');
  assert.equal(sent.at(-1).payload.matchWinner, 1);
}

// 12. レシーバー側は、自分が戻ったらホストの合わせ直しを待ち、届いた状態に合わせてやり直す。
{
  const { game, calls, spoken } = setupMatch(2);
  game.handleConnectionLost();
  game.handleReconnected();
  assert.equal(spoken.at(-1).text, '再接続しました。試合の状態を合わせています。');
  assert.deepEqual(calls, [], 'waits for the host');

  game.handleOpponentAction({ actionType: 'resync', score1: 'x', score2: 2, games1: 1, games2: 0, serverRole: 1, matchWinner: 0 });
  assert.equal(game.onlineSuspended, true, 'invalid resync ignored');

  game.handleOpponentAction({ actionType: 'resync', score1: 5, score2: 4, games1: 1, games2: 1, serverRole: 2, matchWinner: 0 });
  assert.deepEqual([game.scores.p1, game.scores.p2, game.gameScores.p1, game.gameScores.p2, game.serverRole], [5, 4, 1, 1, 2]);
  assert.deepEqual(calls, ['prepare']);
  assert.equal(game.onlineSuspended, false);

  // 試合終了の合わせ直し
  const ended = setupMatch(2);
  ended.game.handleOpponentAction({ actionType: 'resync', score1: 0, score2: 0, games1: 2, games2: 0, serverRole: 1, matchWinner: 1 });
  assert.deepEqual(ended.calls, ['finish:1']);
}

// 13. 自分は切断に気づかず、相手の接続が入れ替わっただけの場合も、試合中なら止めて合わせ直す。
{
  const { game, calls, sent } = setupMatch(1);
  game.handleNetworkMessage({ type: 'opponent_reconnected', payload: {} });
  assert.equal(sent.at(-1).payload.actionType, 'resync');
  assert.deepEqual(calls, ['prepare']);
}

// 14. 再接続できなかったら、その旨を伝えてメニューに戻る。
{
  const { game, spoken, clock } = setupMatch(2);
  game.handleConnectionLost();
  game.handleNetworkDisconnect({ reconnectFailed: true });
  assert.equal(spoken.at(-1).text, 'サーバーに再接続できませんでした。メインメニューに戻ります。');
  clock.advance(6000);
  assert.equal(game.quitCount, 1);
}

// --- NetworkSystem：接続の管理と自動再接続 ---
function setupNet() {
  const clock = makeClock();
  let now = 0;
  const sockets = [];
  class FakeWebSocket {
    constructor(url) { this.url = url; this.readyState = 0; this.closedWith = null; sockets.push(this); }
    close(code) { this.readyState = 3; this.closedWith = code; }
    send(data) { (this.sent ||= []).push(JSON.parse(data)); }
    // テスト用：サーバーからの受信
    receive(msg) { this.onmessage({ data: JSON.stringify(msg) }); }
  }
  FakeWebSocket.OPEN = 1;
  const src = fs.readFileSync('docs/js/network-system.js', 'utf8').replace(/^export class /m, 'class ');
  const ctx = vm.createContext({
    WebSocket: FakeWebSocket, console: { log() {}, warn() {}, error() {} },
    window: { location: { protocol: 'http:', host: 'localhost:8080' } },
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    setInterval: () => 0, clearInterval() {},
    encodeURIComponent, URL, Math, parseInt, Number,
    Date: { now: () => now },
  });
  vm.runInContext(src + '\nglobalThis.NetworkSystem = NetworkSystem;', ctx);
  const events = [];
  const net = new ctx.NetworkSystem(msg => events.push(msg.type));
  net.onDisconnect = info => events.push(info && info.reconnectFailed ? 'disconnect:failed' : 'disconnect');
  net.onError = () => events.push('error');
  net.onConnectionLost = () => events.push('lost');
  net.onReconnected = () => events.push('reconnected');
  const advance = ms => { now += ms; clock.advance(ms); };
  const idOf = ws => new URL(ws.url).searchParams.get('id');
  return { net, sockets, events, advance, idOf };
}
const INIT = { type: 'init', payload: { role: 1, id: 'sv-abc', reconnectSeconds: 5 } };

// 15. 閉じた古い接続のイベントは無視する。自分で閉じるときは終了コード1000を使う。
{
  const { net, sockets, events } = setupNet();
  net.connect('room1', '');
  const first = sockets[0];
  net.disconnect(); // マッチングキャンセル
  assert.equal(first.closedWith, 1000, 'intentional close uses code 1000');
  net.connect('room1', ''); // すぐにもう一度接続
  const second = sockets[1];

  first.onclose(); // 古い接続の close が後から届く
  first.receive({ type: 'opponent_joined', payload: {} });
  assert.deepEqual(events, [], 'stale events are ignored');

  // 選手として登録される前の切断は、従来どおり切断として扱う（再接続しない）
  second.onerror(new Error('x'));
  second.onclose();
  assert.deepEqual(events, ['error', 'disconnect']);
  assert.equal(sockets.length, 2, 'no reconnect before init');
}

// 16. 登録後に切れたら、サーバーが発行したIDで再接続し、戻れたら知らせる。
{
  const { net, sockets, events, idOf } = setupNet();
  net.connect('room1', '');
  sockets[0].receive(INIT);
  sockets[0].onerror(new Error('x')); // 登録後の onerror は切断扱いにしない（onclose で再接続する）
  sockets[0].onclose();
  assert.deepEqual(events, ['init', 'lost']);
  assert.equal(sockets.length, 2, 'reconnect attempted immediately');
  assert.equal(idOf(sockets[1]), 'sv-abc', 'reconnects with the server-issued ID');
  sockets[1].receive(INIT);
  assert.deepEqual(events, ['init', 'lost', 'init', 'reconnected']);
  assert.equal(net.reconnecting, false);
}

// 17. 再接続に失敗したら1秒ごとに試し、時間切れであきらめる。
{
  const { net, sockets, events, advance } = setupNet();
  net.connect('room1', '');
  sockets[0].receive(INIT); // reconnectSeconds: 5
  sockets[0].onclose();
  sockets[1].onclose();      // 1回目の再接続も失敗
  advance(1000);
  assert.equal(sockets.length, 3, 'retried after 1 second');
  sockets[2].onclose();
  advance(1000);
  sockets[3].onclose();
  advance(1000);
  sockets[4].onclose();
  advance(2000);
  assert.equal(events.at(-1), 'disconnect:failed', 'gives up after reconnectSeconds');
  const count = sockets.length;
  advance(5000);
  assert.equal(sockets.length, count, 'no more attempts after giving up');
}

// 18. つながらないまま応答がない接続でも、時間切れであきらめる。
{
  const { net, sockets, events, advance } = setupNet();
  net.connect('room1', '');
  sockets[0].receive(INIT);
  sockets[0].onclose();
  advance(5000);
  assert.equal(events.at(-1), 'disconnect:failed');
  assert.equal(sockets[1].closedWith, 1000, 'pending socket closed on give-up');
}

// 19. 時間切れ後にサーバーが新しい参加者として受け付けた（IDが違う）なら、元の対戦には戻れない。
{
  const { net, sockets, events } = setupNet();
  net.connect('room1', '');
  sockets[0].receive(INIT);
  sockets[0].onclose();
  sockets[1].receive({ type: 'init', payload: { role: 1, id: 'sv-new', reconnectSeconds: 5 } });
  assert.deepEqual(events, ['init', 'lost', 'disconnect:failed'], 'new session is not passed to the game');
  assert.equal(sockets[1].closedWith, 1000);
}

// 20. 自分で切断したら再接続しない。
{
  const { net, sockets, events } = setupNet();
  net.connect('room1', '');
  sockets[0].receive(INIT);
  net.disconnect();
  sockets[0].onclose();
  assert.equal(sockets.length, 1);
  assert.deepEqual(events, ['init']);
}

console.log('network-messages: OK');
