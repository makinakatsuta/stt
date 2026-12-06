import { CANVAS_WIDTH, CANVAS_HEIGHT, PADDLE_WIDTH, BALL_RADIUS, TABLE_FRICTION, Y_NET, Y_DEFENSE_P1, Y_DEFENSE_P2, STATE_MENU, STATE_SERVE_SELECT, STATE_PRE_SERVE_READY, STATE_PRE_SERVE_HEARD, STATE_SERVE_WAITING, STATE_RALLY, STATE_POINT_WON } from './constants.js?v=3.31.47';
import { sounds } from './sound-system.js?v=3.31.59';
import { narrator } from './speech-system.js?v=3.31.65';
import { GAME_TIME_LIMIT_MS, EXPEDITE_RETURN_LIMIT, EASY_CPU_DIFFICULTY_FACTOR, EASY_CPU_RETURN_CHANCE, EASY_RALLY_RETURN_LIMIT, NORMAL_PADDLE_SPEED, NORMAL_CPU_SPEED, HARD_CPU_SPEED, HARD_DIFFICULTY_FACTOR, NORMAL_HIT_ZONE, HARD_HIT_ZONE, NORMAL_PADDLE_MARGIN, HARD_PADDLE_MARGIN, ONLINE_HIT_ZONE, ONLINE_PADDLE_MARGIN, NORMAL_RETURN_MAX_SPEED, NORMAL_OUT_SPEED, EASY_SIDE_OUT_CHANCE, NORMAL_SIDE_OUT_CHANCE, HARD_SIDE_OUT_CHANCE, PADDLE_MIN_X, PADDLE_MAX_X, calculateRallyReturnVelocity, predictedBallX, normalCpuVelocity } from './engine-tuning.js?v=3.31.65';

// 物理計算とCPUの動き：返球判定・ボールの移動・CPUの返球・時間切れ
// GameEngine のメソッドとして game-engine.js で組み込まれる（this は GameEngine）。
export class PhysicsMethods {
  // ==========================================================================
  // 8. 物理エンジン & CPU AI
  // ==========================================================================

  getBallAssistKeys() {
    // Paddle movement is manual only. Never steer it toward the ball.
    return { ...this.keys };

    // 通常ラリーでは自動アシストを使わず、左右入力だけを使う。
    // 返球は Space／タップから tryPlayerReturn() を呼んだ時だけ行う。
    return { ...this.keys };
    /*
    const keys = { ...this.keys };
    if (!this.ball.active || this.state !== STATE_RALLY) return keys;

    const isIncoming = this.role === 1
      ? this.ball.vy > 0 && this.ball.y >= Y_NET
      : this.ball.vy < 0 && this.ball.y <= Y_NET;
    if (!isIncoming || keys.ArrowLeft || keys.ArrowRight) return keys;

    const paddle = this.role === 1 ? this.p1 : this.p2;
    const defenseY = this.role === 1 ? Y_DEFENSE_P1 : Y_DEFENSE_P2;

    // ラケットに到達する頃の X 座標を先読みする。現在位置だけを追うと、
    // 横に速い球や壁で反射する球に対してラケットが後手になる。
    const framesToPaddle = Math.max(0, (defenseY - this.ball.y) / this.ball.vy);
    let targetCenter = this.ball.x + this.ball.vx * framesToPaddle;
    const maxX = CANVAS_WIDTH - BALL_RADIUS;
    const minX = BALL_RADIUS;
    const span = maxX - minX;
    if (span > 0) {
      // 壁反射を折り返し座標に変換して、実際に届く位置を求める。
      let reflected = ((targetCenter - minX) % (span * 2) + span * 2) % (span * 2);
      if (reflected > span) reflected = span * 2 - reflected;
      targetCenter = minX + reflected;
    }
    const targetX = targetCenter - PADDLE_WIDTH / 2;
    if (targetX < paddle.x - 2) keys.ArrowLeft = true;
    if (targetX > paddle.x + 2) keys.ArrowRight = true;
    return keys;
  }

    */
  }

  tryPlayerReturn() {
    if (!this.ball.active || this.state !== STATE_RALLY) return false;

    const paddle = this.role === 1 ? this.p1 : this.p2;
    const defenseY = this.role === 1 ? Y_DEFENSE_P1 : Y_DEFENSE_P2;
    const isIncoming = (this.role === 1 && this.ball.vy > 0) ||
      (this.role === 2 && this.ball.vy < 0);
    const hitZone = this.difficulty === 'easy'
      ? 130
      : this.difficulty === 'hard' ? (this.mode === 'cpu' ? HARD_HIT_ZONE : 95)
        : this.mode === 'cpu' ? NORMAL_HIT_ZONE : ONLINE_HIT_ZONE;
    const normalPaddleMargin = (this.mode === 'cpu'
      ? NORMAL_PADDLE_MARGIN : ONLINE_PADDLE_MARGIN) + BALL_RADIUS;
    const paddleMargin = this.difficulty === 'easy'
      ? 45 + BALL_RADIUS
      : this.difficulty === 'hard' ? (this.mode === 'cpu' ? HARD_PADDLE_MARGIN : 50) : normalPaddleMargin;
    const isNearPaddle = Math.abs(this.ball.y - defenseY) < hitZone;
    const hitPaddle = this.ball.x >= paddle.x - paddleMargin &&
      this.ball.x <= paddle.x + PADDLE_WIDTH + paddleMargin;

    if (!isIncoming || !isNearPaddle || !hitPaddle) {
      console.debug('[STT return rejected]', {
        role: this.role,
        ball: { x: this.ball.x, y: this.ball.y, vx: this.ball.vx, vy: this.ball.vy },
        paddleX: paddle.x,
        defenseY,
        isIncoming,
        isNearPaddle,
        hitPaddle
      });
      return false;
    }

    this.pendingSwingUntil = 0;
    this.ball.y = defenseY;
    const relativeHitPos = (this.ball.x - (paddle.x + PADDLE_WIDTH / 2)) / (PADDLE_WIDTH / 2);
    const returnVelocity = calculateRallyReturnVelocity(
      this.ball.vx,
      this.ball.vy,
      relativeHitPos,
      this.difficulty,
      this.role === 1 ? -1 : 1
    );
    this.ball.vx = returnVelocity.vx;
    this.ball.vy = returnVelocity.vy;

    sounds.playSwingSound(paddle.x + PADDLE_WIDTH / 2, defenseY);
    sounds.playHitSound(this.ball.x, defenseY);
    sounds.playServeRollSound(this.ball.x, defenseY);
    sounds.startRallyMusic();
    sounds.playSuccessChime(this.ball.x, this.difficulty === 'easy', defenseY);
    this.recordRallyReturn(this.role);
    this.addRipple(this.ball.x, this.ball.y, this.role === 1 ? 'hit_p1' : 'hit');
    console.debug('[STT return success]', {
      role: this.role,
      x: this.ball.x,
      y: this.ball.y,
      vx: this.ball.vx,
      vy: this.ball.vy
    });

    if (this.mode === 'online') {
      this.net.send('action', {
        actionType: 'ball_hit',
        x: this.ball.x,
        y: this.ball.y,
        vx: this.ball.vx,
        vy: this.ball.vy
      });
    }
    return true;
  }

  processBufferedSwing() {
    if (!this.pendingSwingUntil) return;

    if (Date.now() > this.pendingSwingUntil || this.state !== STATE_RALLY) {
      this.pendingSwingUntil = 0;
      return;
    }

    // handleActionInput() が現在のボール位置で成功判定を行う。
    // 成功すればそこで pendingSwingUntil がクリアされる。
    const pendingUntil = this.pendingSwingUntil;
    this.pendingSwingUntil = 0;
    this.handleActionInput();

    // まだ判定帯に届いていない場合は、残り時間だけ保留を継続する。
    if (this.state === STATE_RALLY && this.pendingSwingUntil === 0 && Date.now() < pendingUntil) {
      this.pendingSwingUntil = pendingUntil;
    }
  }

  /**
   * ゲームの物理アップデート (1フレームごとの処理)。
   */
  updatePhysics() {
    if (this.isGameplayPaused) return;
    if (this.ball.active && this.state === STATE_RALLY) this.processBufferedSwing();
    this.prepareNormalCpuShot();
    try {
      const physicsKeys = this.getBallAssistKeys();
      // 待機中はラケットを動かしてもボールを動かさない（JS/WASM共通）。
      if (this.state === STATE_SERVE_SELECT || this.state === STATE_PRE_SERVE_READY ||
          this.state === STATE_PRE_SERVE_HEARD ||
          this.state === STATE_SERVE_WAITING) {
        if (this.serverRole === 1) {
          this.p1.x = Math.max((CANVAS_WIDTH - PADDLE_WIDTH) / 2, Math.min(PADDLE_MAX_X, this.p1.x));
        } else {
          this.p2.x = Math.max((CANVAS_WIDTH - PADDLE_WIDTH) / 2, Math.min(PADDLE_MAX_X, this.p2.x));
        }
        this.ball.vx = 0;
        this.ball.vy = 0;
      }

      // Go WebAssembly版の物理演算がロードされている場合はそれを使用
      if (typeof window.updatePhysicsWasm === 'function') {
      const result = window.updatePhysicsWasm(
        this.ball,
        this.p1,
        this.p2,
        physicsKeys,
        this.mode,
        this.state,
        this.role,
        this.difficulty,
        Date.now(),
        this.useTilt && this.tiltSpeed !== undefined ? Math.max(0, Math.min(1, this.tiltSpeed)) : 1,
        Math.random
      );

      if (result) {
        // パドルの位置更新
        this.p1.x = result.p1.x;
        this.p2.x = result.p2.x;

        // 自分（プレイヤー）とCPUのラケット移動音の処理
        const myPaddleX = this.role === 1 ? this.p1.x : this.p2.x;
        const oppPaddleX = this.role === 1 ? this.p2.x : this.p1.x;

        const myDeltaX = Math.abs(myPaddleX - (this.lastMyPaddleX || myPaddleX));
        const oppDeltaX = Math.abs(oppPaddleX - (this.lastOppPaddleX || oppPaddleX));

        const now = Date.now();
        if (myDeltaX > 0.1) {
          sounds.startFootstepLoop(myPaddleX + PADDLE_WIDTH / 2);
          this.lastFootstepTime = now;
        } else if (myDeltaX <= 0.1) {
          // ラケットが止まった瞬間に足音も完全停止する。
          sounds.stopFootstepLoop(true);
        }
        // 中央判定 (コート中央 X=400 に対し、ラケット中心が 370〜430 の範囲内)
        const myCenterPos = myPaddleX + PADDLE_WIDTH / 2;
        const isInCenter = Math.abs(myCenterPos - (CANVAS_WIDTH / 2)) < 30;

        // 中央に入った瞬間に位置確認処理を呼ぶ。振動は対応環境のみ、合成音は通常設定では無効。
        if (isInCenter && !this.wasInCenter) {
          sounds.playCenterBeep(myCenterPos);
        }
        this.wasInCenter = isInCenter;

        this.lastMyPaddleX = myPaddleX;
        this.lastOppPaddleX = oppPaddleX;

        // パドル位置の同期 (オンライン対戦用)
        const paddle = this.role === 1 ? this.p1 : this.p2;
        this.syncPaddlePosition(paddle.x);

        // ボール状態の更新
        // オンライン対戦時: Player2（クライアント）はボール位置をWASMの独立計算では上書きしない。
        // ただし、スマホ同士の対戦でタップ当たり判定が機能するよう、
        // Player2でもserve/ball_hit受信後にローカル補間計算（移動のみ）を行う。
        // （得点判定はPlayer1のみが送信するため、二重カウントは発生しない）
        if (this.mode !== 'online' || this.role !== 2) {
          this.ball.x = result.ball.x;
          this.ball.y = result.ball.y;
          this.ball.vx = result.ball.vx;
          this.ball.vy = result.ball.vy;
          this.ball.active = result.ball.active;
          this.ball.easyCpuAttempted = result.ball.easyCpuAttempted === true;
          this.ball.normalCpuAttempted = result.ball.normalCpuAttempted === true;
          this.ball.hardCpuAttempted = result.ball.hardCpuAttempted === true;
        } else {
          // Player2: ボールの移動補間のみ行う（壁反射・ネット跳ね返りのみ、スコア判定なし）
          if (this.ball.active && this.state === STATE_RALLY) {
            this.ball.vx *= TABLE_FRICTION;
            this.ball.vy *= TABLE_FRICTION;
            this.ball.x += this.ball.vx;
            this.ball.y += this.ball.vy;
            // 左右壁反射
            if (this.ball.x - BALL_RADIUS <= 0) {
              this.ball.x = BALL_RADIUS;
              this.ball.vx = -this.ball.vx * 0.85;
            } else if (this.ball.x + BALL_RADIUS >= CANVAS_WIDTH) {
              this.ball.x = CANVAS_WIDTH - BALL_RADIUS;
              this.ball.vx = -this.ball.vx * 0.85;
            }
          }
        }

        // 立体音響のアップデート
        if (this.ball.active && this.state === STATE_RALLY) {
          sounds.updateBallSound(this.ball.x, this.ball.y, this.ball.vx, this.ball.vy);
        }

        // イベントの処理 (音、エフェクト、得点、通信同期)
        if (result.events && result.events.length > 0) {
          result.events.forEach(evt => {
            if (evt.type === 'wall_hit') {
              sounds.playFrameSound(evt.x);
              this.addRipple(evt.x, evt.y, 'wall');
            } else if (evt.type === 'net_hit') {
              sounds.playNetSound(evt.x);
              this.addRipple(evt.x, evt.y, 'net');
            } else if (evt.type === 'ball_hit') {
              const isCpuHit = this.mode === 'cpu' && evt.player !== this.role;
              if (isCpuHit) {
                sounds.playCpuHitSound(evt.x, evt.y);
              } else {
                sounds.playHitSound(evt.x);
              }
              sounds.playServeRollSound(evt.x, evt.y);
              sounds.startRallyMusic();
              if (evt.vy < 0 || evt.player === 1) {
                this.addRipple(evt.x, evt.y, 'hit_p1');
              } else {
                this.addRipple(evt.x, evt.y, 'hit');
              }
              this.recordRallyReturn(evt.player);

              if (this.mode === 'online' && this.role === evt.player) {
                this.net.send('action', {
                  actionType: 'ball_hit',
                  x: evt.x,
                  y: evt.y,
                  vx: evt.vx,
                  vy: evt.vy
                });
              }
            } else if (evt.type === 'score') {
              // Feature #6: ボール停止位置音の再生
              if (evt.reason === 'stop') {
                sounds.playBallStopSound(this.ball.x);
              }
              // オンライン対戦時: Player2（クライアント）はローカルの score イベントを無視し、
              // Player1（ホスト）から送られてくる 'point' メッセージでのみ得点を更新する
              if (this.mode === 'online' && this.role === 2) {
                if (evt.reason === 'stop') {
                  sounds.updateBallSound(this.ball.x, this.ball.y, 0, 0);
                }
                // Player2 はここで処理を終わらせ、ホストの判定を待つ
                return;
              }

              if (this.mode === 'online') {
                // Player1（ホスト）が得点を決定・同期する
                if (evt.winner === 2) {
                  // 自分（Player1）がミスした場合は即座に判定
                  if (evt.reason === 'stop') {
                    sounds.updateBallSound(this.ball.x, this.ball.y, 0, 0);
                  }
                  this.awardPointTo(evt.winner, evt.reason);
                } else {
                  // 相手がミスした場合は、遅延パケット到着を考慮して300ms保留する
                  if (this.pendingScoreTimeout) this.cancelGameplayTask(this.pendingScoreTimeout);
                  this.pendingScoreTimeout = this.scheduleGameplayTask(() => {
                    if (this.state === STATE_RALLY) { // まだラリー中であれば確定
                      if (evt.reason === 'stop') {
                        sounds.updateBallSound(this.ball.x, this.ball.y, 0, 0);
                      }
                      this.awardPointTo(evt.winner, evt.reason);
                    }
                    this.pendingScoreTimeout = null;
                  }, 300); // 300msのバッファ
                }
              } else {
                // CPU戦などは即座に判定
                if (evt.reason === 'stop') {
                  sounds.updateBallSound(this.ball.x, this.ball.y, 0, 0);
                }
                this.awardPointTo(evt.winner, evt.reason);
              }
            }
          });
        }
      }

      // 公式ルールにおける時間制限 (オーバータイム) のチェック
      this.checkTimeouts();
      return;
    }

    // 1. プレイヤーのラケット移動 (矢印キー / A,Dキー / チルト比例制御)
    // チルト操作時: 傾き比率 (0〜1) × 難易度別の最大速度で比例移動
    // キーボード操作時: 難易度別の最大速度で移動
    // Normal and Hard use the same responsive paddle speed.
    // チルト操作時は、この最大速度に傾き比率 (0〜1) を掛けて比例移動する。
    const maxSpeed = this.difficulty === 'hard'
      ? NORMAL_PADDLE_SPEED
      : this.difficulty === 'normal' ? NORMAL_PADDLE_SPEED : 11.5;
    const paddle = this.role === 1 ? this.p1 : this.p2;
    const isAssistMove = !this.keys['ArrowLeft'] && !this.keys['ArrowRight'] &&
      (physicsKeys['ArrowLeft'] || physicsKeys['ArrowRight']);

    if (physicsKeys['ArrowLeft']) {
      // チルト操作中は比例速度を使用、キーボードは最大速度
      const speed = !isAssistMove && this.useTilt && this.tiltSpeed !== undefined
        ? maxSpeed * this.tiltSpeed
        : maxSpeed;
      paddle.x -= speed;
      if (paddle.x < PADDLE_MIN_X) paddle.x = PADDLE_MIN_X;
      this.syncPaddlePosition(paddle.x);
    }
    if (physicsKeys['ArrowRight']) {
      const speed = !isAssistMove && this.useTilt && this.tiltSpeed !== undefined
        ? maxSpeed * this.tiltSpeed
        : maxSpeed;
      paddle.x += speed;
      if (paddle.x > PADDLE_MAX_X) paddle.x = PADDLE_MAX_X;
      this.syncPaddlePosition(paddle.x);
    }

    // 2. CPUのAI (CPU戦かつ相手のターン時)
    const myPaddleX = paddle.x;
    const myDeltaX = Math.abs(myPaddleX - this.lastMyPaddleX);
    const now = Date.now();
    if (myDeltaX > 0.1) {
      sounds.startFootstepLoop(myPaddleX + PADDLE_WIDTH / 2);
      this.lastFootstepTime = now;
    } else if (myDeltaX <= 0.1) {
      // ラケットが止まった瞬間に足音も完全停止する。
      sounds.stopFootstepLoop(true);
    }
    this.lastMyPaddleX = myPaddleX;

    if (this.mode === 'cpu' && this.state === STATE_RALLY &&
        (this.role === 1 ? this.ball.vy < 0 : this.ball.vy > 0)) {
      const cpuPaddle = this.role === 1 ? this.p2 : this.p1;
      const cpuDefenseY = this.role === 1 ? Y_DEFENSE_P2 : Y_DEFENSE_P1;
      // 難易度に応じたCPUの追従速度とブレを設定
      let cpuSpeed = 4.5;
      let targetOffset = 0;

      switch (this.difficulty) {
        case 'easy':
          // 簡単モードはゆっくり追従し、返球回数と打球ごとの判定で難易度を抑える。
          cpuSpeed = 4.05 * EASY_CPU_DIFFICULTY_FACTOR;
          targetOffset = Math.sin(Date.now() / 600) * 8; // 微小なブレのみ（自然な動きの演出用）
          break;
        case 'normal':
          cpuSpeed = NORMAL_CPU_SPEED;
          targetOffset = Math.sin(Date.now() / 600) * 6;
          break;
        case 'hard':
          cpuSpeed = HARD_CPU_SPEED;
          targetOffset = 0; // ブレなし、常に正確にボールの中心を狙う
          break;
      }

      const targetX = predictedBallX(this.ball.x, this.ball.y, this.ball.vx, this.ball.vy, cpuDefenseY);
      const cpuTarget = targetX - PADDLE_WIDTH / 2 + targetOffset;
      if (this.difficulty !== 'easy') cpuSpeed = Math.min(cpuSpeed, Math.abs(cpuTarget - cpuPaddle.x));

      if (cpuPaddle.x < cpuTarget) {
        cpuPaddle.x += cpuSpeed;
        if (cpuPaddle.x > PADDLE_MAX_X) cpuPaddle.x = PADDLE_MAX_X;
      } else if (cpuPaddle.x > cpuTarget) {
        cpuPaddle.x -= cpuSpeed;
        if (cpuPaddle.x < PADDLE_MIN_X) cpuPaddle.x = PADDLE_MIN_X;
      }
    }

    // 3. ボールの運動計算 (ラリー中のみ移動)
    // オンライン対戦で Player2（クライアント）の場合、得点判定を伴うWASM物理計算はスキップ済み。
    // ただし、タップ当たり判定のためにPlayer2でもローカル補間計算を行う（JSフォールバック）。
    if (this.mode === 'online' && this.role === 2 && this.ball.active && this.state === STATE_RALLY) {
      // Player2: 移動補間のみ（壁反射込み、スコア判定なし）
      this.ball.vx *= TABLE_FRICTION;
      this.ball.vy *= TABLE_FRICTION;
      this.ball.x += this.ball.vx;
      this.ball.y += this.ball.vy;
      if (this.ball.x - BALL_RADIUS <= 0) {
        this.ball.x = BALL_RADIUS;
        this.ball.vx = -this.ball.vx * 0.85;
      } else if (this.ball.x + BALL_RADIUS >= CANVAS_WIDTH) {
        this.ball.x = CANVAS_WIDTH - BALL_RADIUS;
        this.ball.vx = -this.ball.vx * 0.85;
      }
      sounds.updateBallSound(this.ball.x, this.ball.y, this.ball.vx, this.ball.vy);

    }
    const shouldComputeBall = !(this.mode === 'online' && this.role === 2);
    if (shouldComputeBall && this.ball.active && this.state === STATE_RALLY) {
      // 摩擦による減速
      this.ball.vx *= TABLE_FRICTION;
      this.ball.vy *= TABLE_FRICTION;

      this.ball.x += this.ball.vx;
      this.ball.y += this.ball.vy;

      // 立体音響のアップデート
      sounds.updateBallSound(this.ball.x, this.ball.y, this.ball.vx, this.ball.vy);


      // --- 左右サイド境界 (X=0, X=800) の壁反射 ---
      // STTでは横端は壁。壁に当たっただけでは失点にせず、反射音を案内する。
      if (this.ball.x - BALL_RADIUS <= 0) {
        this.ball.x = BALL_RADIUS;
        const sideOutChance = this.difficulty === 'easy' ? EASY_SIDE_OUT_CHANCE
          : this.difficulty === 'hard' ? HARD_SIDE_OUT_CHANCE : NORMAL_SIDE_OUT_CHANCE;
        if (Math.random() < sideOutChance) {
          this.awardPointTo(this.ball.vy < 0 ? 2 : 1, 'out');
          return;
        } else {
          this.ball.vx = -this.ball.vx * 0.85;
          sounds.playFrameSound(this.ball.x);
          this.addRipple(this.ball.x, this.ball.y, 'wall');
        }
      } else if (this.ball.x + BALL_RADIUS >= CANVAS_WIDTH) {
        this.ball.x = CANVAS_WIDTH - BALL_RADIUS;
        const sideOutChance = this.difficulty === 'easy' ? EASY_SIDE_OUT_CHANCE
          : this.difficulty === 'hard' ? HARD_SIDE_OUT_CHANCE : NORMAL_SIDE_OUT_CHANCE;
        if (Math.random() < sideOutChance) {
          this.awardPointTo(this.ball.vy < 0 ? 2 : 1, 'out');
          return;
        } else {
          this.ball.vx = -this.ball.vx * 0.85;
          sounds.playFrameSound(this.ball.x);
          this.addRipple(this.ball.x, this.ball.y, 'wall');
        }
      }

      // --- ネット (Y=250) の通過判定 ---
      // 稀に、または特定の条件でネットに引っかかる判定を追加
      const wasAboveNet = (this.ball.y - this.ball.vy) < Y_NET;
      const isBelowNet = this.ball.y >= Y_NET;
      if (wasAboveNet === isBelowNet && Math.abs(this.ball.vx) > 8) {
        // 速度が速すぎて「ネットの下を通らず、浮き上がってネットに当たった」想定の処理
        if (Math.random() < 0.25) {
          sounds.playNetSound(this.ball.x);
          this.addRipple(this.ball.x, this.ball.y, 'net');
          this.ball.vy = -this.ball.vy * 0.3; // 弱く跳ね返る
          this.ball.vx *= 0.5;
          return;
        }
      }

      // --- プレイヤー1 (手前自分 Y=400〜500) の衝突/打ち返し判定 ---
      if (this.ball.vy > 0 && this.ball.y >= Y_DEFENSE_P1 && this.ball.y <= Y_DEFENSE_P1 + 25) {
        // P1がCPUの場合のみ自動で打ち返す（人間プレイヤーの場合はSpaceキー入力でのみ打ち返せる）
        const isP1Cpu = (this.mode === 'cpu' && this.role === 2);
        if (isP1Cpu) {
          const hitPaddle = this.ball.x >= this.p1.x && this.ball.x <= this.p1.x + PADDLE_WIDTH;
          const cpuReturnChance = this.ball.playerServePending ? this.ball.serveReturnChance : this.difficulty === 'easy' ? (this.ball.easyReturnCount < 2 ? 1 : EASY_CPU_RETURN_CHANCE)
            : this.ball.normalReturnChance;
          if (this.canCpuReturn() && hitPaddle && Math.random() < cpuReturnChance) {
            this.ball.y = Y_DEFENSE_P1;
            const relativeHitPos = (this.ball.x - (this.p1.x + PADDLE_WIDTH / 2)) / (PADDLE_WIDTH / 2);
            // 改善①②④: 難易度別の返球横速度・縦加速
            const returnVelocity = this.difficulty !== 'easy' ? normalCpuVelocity(this.ball, -1) : calculateRallyReturnVelocity(
              this.ball.vx,
              this.ball.vy,
              relativeHitPos,
              this.difficulty,
              -1,
              true
            );
            this.ball.vx = returnVelocity.vx;
            this.ball.vy = returnVelocity.vy;

            sounds.playCpuHitSound(this.ball.x, this.ball.y);
            sounds.playServeRollSound(this.ball.x, this.ball.y);
            sounds.startRallyMusic();
            this.addRipple(this.ball.x, this.ball.y, 'hit_p1');
            this.recordRallyReturn(1);
          }
        }
      }

      // --- プレイヤー2 (奥相手 Y=100〜0) の衝突/打ち返し判定 ---
      if (this.ball.vy < 0 && this.ball.y <= Y_DEFENSE_P2 && this.ball.y >= Y_DEFENSE_P2 - 25) {
        // P2がCPUの場合のみ自動で打ち返す（人間プレイヤーの場合はSpaceキー入力でのみ打ち返せる）
        const isP2Cpu = (this.mode === 'cpu' && this.role === 1);
        if (isP2Cpu) {
          const hitPaddle = this.ball.x >= this.p2.x && this.ball.x <= this.p2.x + PADDLE_WIDTH;
          const cpuReturnChance = this.ball.playerServePending ? this.ball.serveReturnChance : this.difficulty === 'easy' ? (this.ball.easyReturnCount < 2 ? 1 : EASY_CPU_RETURN_CHANCE)
            : this.ball.normalReturnChance;
          if (this.canCpuReturn() && hitPaddle && Math.random() < cpuReturnChance) {
            this.ball.y = Y_DEFENSE_P2;
            const relativeHitPos = (this.ball.x - (this.p2.x + PADDLE_WIDTH / 2)) / (PADDLE_WIDTH / 2);
            // 改善①②④: 難易度別の返球横速度・縦加速
            const returnVelocity = this.difficulty !== 'easy' ? normalCpuVelocity(this.ball, 1) : calculateRallyReturnVelocity(
              this.ball.vx,
              this.ball.vy,
              relativeHitPos,
              this.difficulty,
              1,
              true
            );
            this.ball.vx = returnVelocity.vx;
            this.ball.vy = returnVelocity.vy;

            sounds.playCpuHitSound(this.ball.x, this.ball.y);
            sounds.playServeRollSound(this.ball.x, this.ball.y);
            sounds.startRallyMusic();
            this.addRipple(this.ball.x, this.ball.y, 'hit');
            this.recordRallyReturn(2);
            // CPUの打球は共通の打球音で知らせ、審判の通知を上書きしない。
          }
        }
      }

      // --- 得点・セーフ・アウト・停止判定 (STT公式ルールブック 1.7.12, 1.9.1, 1.9.2 に準拠) ---
      // エンドフレームに触れた時点でプレー中ではなくなる。ここでは物理モデル上、
      // エンドフレーム通過時の速度を「次に最初に当たる場所」の近似として使い、
      // そのラリーを直ちにセーフまたはアウトとして確定する。

      // 1. 自分側 (P1) のエンドフレーム到達。P2の打球なので、
      //    セーフならP2、アウトならP1にポイント。
      if (this.ball.y > CANVAS_HEIGHT) {
        const outSpeed = this.difficulty === 'hard'
          ? NORMAL_OUT_SPEED * HARD_DIFFICULTY_FACTOR : NORMAL_OUT_SPEED;
        const reason = Math.abs(this.ball.vy) > outSpeed ? 'out' : 'safe';
        sounds.playFrameSound(this.ball.x, CANVAS_HEIGHT);
        this.awardPointTo(reason === 'out' ? 1 : 2, reason);
      }

      // 2. 相手側 (P2) のエンドフレーム到達。P1の打球なので、
      //    セーフならP1、アウトならP2にポイント。
      else if (this.ball.y < 0) {
        const outSpeed = this.difficulty === 'hard'
          ? NORMAL_OUT_SPEED * HARD_DIFFICULTY_FACTOR : NORMAL_OUT_SPEED;
        const reason = Math.abs(this.ball.vy) > outSpeed ? 'out' : 'safe';
        sounds.playFrameSound(this.ball.x, 0);
        this.awardPointTo(reason === 'out' ? 2 : 1, reason);
      }

      // 3. ボールの摩擦停止判定 (守備コート内停止＝ストップボール、前コート停止＝前コートストップ)
      const ballSpeed = Math.sqrt(this.ball.vx * this.ball.vx + this.ball.vy * this.ball.vy);
      if (ballSpeed < 0.12) {
        this.ball.vx = 0;
        this.ball.vy = 0;
        sounds.playBallStopSound(this.ball.x, this.ball.y);
        sounds.updateBallSound(this.ball.x, this.ball.y, 0, 0);

        if (this.ball.y >= Y_DEFENSE_P1) {
          // プレイヤー1の守備コート内で停止 -> プレイヤー2のストップボール得点
          this.awardPointTo(2, 'stop');
        } else if (this.ball.y <= Y_DEFENSE_P2) {
          // プレイヤー2の守備コート内で停止 -> プレイヤー1のストップボール得点
          this.awardPointTo(1, 'stop');
        } else {
          // 前コート（ネット付近）で停止 -> 打球者の前コートストップ失点
          if (this.ball.y > Y_NET) {
            // P1側前コートで失速・停止 -> P1の失点、P2の得点
            this.awardPointTo(2, 'front_stop');
          } else {
            // P2側前コートで失速・停止 -> P2の失点、P1の得点
            this.awardPointTo(1, 'front_stop');
          }
        }
      }
    }

    // 4. 公式ルールにおける時間制限 (オーバータイム) のチェック
    this.checkTimeouts();
    } catch (err) {
      console.error("Error in updatePhysics:", err);
      const instructions = document.getElementById('play-instructions');
      if (instructions) {
        instructions.textContent = "エラー発生: " + err.message;
      }
    }
  }

  /**
   * 自分のラケット位置をネットワーク同期します (流量制限を行い負荷低減)。
   */
  syncPaddlePosition(x) {
    if (this.mode !== 'online') return;
    // 30ms 以内の重複送信を防いでサーバー負荷を抑制する（スロットル）
    const now = Date.now();
    if (now - this.net.paddleLastSent < 30) return;
    this.net.paddleLastSent = now;
    this.net.send('action', { actionType: 'paddle', x: x });
  }

  /**
   * STT公式ルールに基づく秒数制限をチェックし、違反時は失点処理を行います。
   */
  prepareNormalCpuShot() {
    // Historical normal* fields hold the shared Normal/Hard shot plan.
    if (this.mode !== 'cpu' || !['normal', 'hard'].includes(this.difficulty) ||
        this.state !== STATE_RALLY || !this.ball.active || this.ball.normalPlanReady) return;
    const towardCpu = this.role === 1 ? this.ball.vy < 0 : this.ball.vy > 0;
    if (!towardCpu) return;
    const cpu = this.role === 1 ? this.p2 : this.p1;
    const player = this.role === 1 ? this.p1 : this.p2;
    const defenseY = this.role === 1 ? Y_DEFENSE_P2 : Y_DEFENSE_P1;
    const arrivalX = predictedBallX(this.ball.x, this.ball.y, this.ball.vx, this.ball.vy, defenseY);
    const travel = Math.abs(arrivalX - (cpu.x + PADDLE_WIDTH / 2));
    // Judge the time available to reach this shot, not the rally length.
    // The plan is shared by JS/WASM and stays fixed until the next shot.
    const frames = Math.abs((defenseY - this.ball.y) / this.ball.vy);
    const hard = this.difficulty === 'hard';
    const pressure = Math.min(1, Math.max(0, travel - PADDLE_WIDTH / 2) /
      Math.max(PADDLE_WIDTH / 2, frames * (hard ? HARD_CPU_SPEED : NORMAL_CPU_SPEED)));
    const incomingSpeed = Math.hypot(this.ball.vx, this.ball.vy);
    const returns = this.normalReturnCount || 0;
    // Placement, pace and sustained rallies create openings.
    this.ball.normalReturnChance = 0.86 - pressure * 0.12 -
      Math.min(0.01, Math.max(0, incomingSpeed - 8) * 0.0025) -
      Math.min(0.04, returns * 0.004);
    // Both players count; six returns means three exchanges.
    const spread = returns === 0 ? (hard ? 25 : 15)
      : returns < 6 ? (hard ? 75 : 55) : (hard ? 120 : 80);
    let offset = (Math.random() * 2 - 1) * spread;
    if (hard && returns >= 6 && pressure < 0.6 && Math.random() < 0.3) {
      const playerCenter = player.x + PADDLE_WIDTH / 2;
      const side = playerCenter === 400 ? (Math.random() < 0.5 ? -1 : 1)
        : playerCenter < 400 ? 1 : -1;
      offset = side * (100 + Math.random() * 25);
    }
    this.ball.normalTargetX = Math.max(BALL_RADIUS,
      Math.min(CANVAS_WIDTH - BALL_RADIUS, arrivalX + offset));
    this.ball.normalSpeed = Math.max(5.0, Math.min(NORMAL_RETURN_MAX_SPEED,
      incomingSpeed * 0.75 + 5.8 * 0.25 + (Math.random() - 0.5) * 0.6 - pressure * 0.7));
    if (this.difficulty === 'hard') {
      // A stronger opponent reaches more balls and attacks the open court.
      // Share the fixed plan with WASM; accurate tracking must not flatten shots.
      // Moving the CPU and sustaining a rally earn more chances to score.
      // Twelve total returns add fatigue; keep one fixed shared JS/WASM plan.
      let hardReturnChance = 0.90 - pressure * 0.08 -
        Math.min(0.01, Math.max(0, incomingSpeed - 8) * 0.0025);
      if (returns >= 6) hardReturnChance -= 0.02;
      if (returns >= 12) hardReturnChance -= 0.025;
      this.ball.normalReturnChance = Math.max(0.76, Math.min(0.90, hardReturnChance));
      const minSpeed = returns === 0 ? 6.5 : 6.8;
      const maxSpeed = returns === 0 ? 7.2 : returns < 6 ? 7.6 : 7.8;
      this.ball.normalSpeed = minSpeed + Math.random() * (maxSpeed - minSpeed);
    }
    this.ball.normalPlanReady = true;
  }

  canCpuReturn() {
    if (this.difficulty === 'hard') {
      if (this.ball.hardCpuAttempted) return false;
      this.ball.hardCpuAttempted = true;
      return true;
    }
    if (this.difficulty === 'normal') {
      if (this.ball.normalCpuAttempted) return false;
      this.ball.normalCpuAttempted = true;
      return true;
    }
    if (this.difficulty !== 'easy') return true;
    if (this.ball.easyCpuAttempted) return false;
    this.ball.easyCpuAttempted = true;
    // Leave room for the player's last return, then let the CPU miss.
    return this.ball.easyReturnCount < EASY_RALLY_RETURN_LIMIT - 1;
  }

  recordRallyReturn(player) {
    this.ball.playerServePending = false;
    if (this.mode === 'cpu' && player === this.role) this.ball.hardCpuAttempted = false;
    if (this.mode === 'cpu' && ['normal', 'hard'].includes(this.difficulty)) {
      this.normalReturnCount = (this.normalReturnCount || 0) + 1;
      if (player === this.role) {
        this.ball.normalPlanReady = false;
        this.ball.normalCpuAttempted = false;
        this.prepareNormalCpuShot();
      }
    }
    if (this.mode === 'cpu' && this.difficulty === 'easy') {
      this.ball.easyReturnCount++;
      if (player === this.role) this.ball.easyCpuAttempted = false;
    }
    if (this.expediteRuleActive && player !== this.serverRole) {
      this.rallyReturnCount++;
    }
  }

  checkTimeouts() {
    if (this.state === STATE_POINT_WON || this.state === STATE_MENU) return;

    const elapsed = (Date.now() - this.stateStartTime) / 1000;

    // STT 1.12: apply the expedite system after ten minutes, except for
    // the late-game score range where the rule is not applied.
    if (!this.expediteRuleActive && this.gameStartTime > 0 &&
        Date.now() - this.gameStartTime >= GAME_TIME_LIMIT_MS) {
      const p1 = this.scores.p1;
      const p2 = this.scores.p2;
      const lateGameException = (p1 === 9 && p2 === 9) ||
        (p1 >= 10 && p2 >= 8) || (p2 >= 10 && p1 >= 8);
      if (!lateGameException) {
        this.expediteRuleActive = true;
        this.rallyReturnCount = 0;
        narrator.speak('促進ルールを適用します。レシーバーが7回返球するとラリーを終了します。', true);
      }
    }

    if (this.expediteRuleActive && this.state === STATE_RALLY &&
        this.rallyReturnCount >= EXPEDITE_RETURN_LIMIT) {
      const receiver = this.serverRole === 1 ? 2 : 1;
      this.awardPointTo(receiver, 'expedite');
      return;
    }

    // 練習用の設定（CPU対戦のみ）では、サービスの時間制限（オーバータイム）を適用しない。
    if (this.mode === 'cpu' && this.noServeTimeLimit) return;

    if (this.state === STATE_PRE_SERVE_READY) {
      // サーバーは「プレー」宣告から10秒以内に「いきます」と言わなければならない
      if (elapsed > 10.0) {
        const offender = this.serverRole;
        const winner = offender === 1 ? 2 : 1;
        this.awardPointTo(winner, 'overtime');
      }
    }
    else if (this.state === STATE_PRE_SERVE_HEARD) {
      // レシーバーは「いきます」から5秒以内に「はい」と言わなければならない
      if (elapsed > 5.0) {
        const offender = this.serverRole === 1 ? 2 : 1; // サーバーと逆がレシーバー
        const winner = offender === 1 ? 2 : 1;
        this.awardPointTo(winner, 'overtime');
      }
    }
    else if (this.state === STATE_SERVE_WAITING) {
      // サーバーは「はい」から5秒以内にサーブを打たなければならない
      if (elapsed > 5.0) {
        const offender = this.serverRole;
        const winner = offender === 1 ? 2 : 1;
        this.awardPointTo(winner, 'overtime');
      }
    }
  }
}
