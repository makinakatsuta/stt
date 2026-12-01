import { CANVAS_WIDTH, PADDLE_WIDTH, STATE_MENU } from './constants.js?v=3.31.47';
import { narrator } from './speech-system.js?v=3.31.56';
import { MOTION_FILTER_ALPHA, MOTION_START_DEADZONE, MOTION_STOP_DEADZONE } from './engine-tuning.js?v=3.31.60';

// スマートフォンの傾き操作：センサーの許可・入力の平滑化・ラケット位置のリセット
// GameEngine のメソッドとして game-engine.js で組み込まれる（this は GameEngine）。
export class MotionMethods {
  // ==========================================================================
  // 11. モバイル・アクセシビリティ（チルト操作等）の処理
  // ==========================================================================

  /**
   * DeviceMotion（加速度センサー）の使用許可を要求します。
   * - iOS 13+: DeviceMotionEvent.requestPermission() によるダイアログ表示が必要
   * - Android / その他: 自動的に有効化
   * - Windows PC / 非対応端末: センサー非対応として無効化
   */
  requestDeviceMotionPermission() {
    if (typeof DeviceMotionEvent !== 'undefined' && typeof DeviceMotionEvent.requestPermission === 'function') {
      // iOS 13+ — ユーザー操作のコンテキストで呼ぶ必要がある
      DeviceMotionEvent.requestPermission()
        .then(permissionState => {
          if (permissionState === 'granted') {
            this.enableMotionControl();
          } else {
            console.log("DeviceMotion permission denied.");
            const chk = document.getElementById('chk-use-tilt');
            if (chk) chk.checked = false;
            this.useTilt = false;
            narrator.speak("センサーのアクセス許可が得られなかったため、体移動操作は無効化されました。Bluetoothキーボードをお使いください。");
          }
        })
        .catch(err => {
          console.error("DeviceMotion permission error:", err);
          const chk = document.getElementById('chk-use-tilt');
          if (chk) chk.checked = false;
          this.useTilt = false;
        });
    } else if (typeof DeviceMotionEvent !== 'undefined' && ('ondevicemotion' in window || window.DeviceMotionEvent)) {
      // Android / 非iOS — 許可ダイアログ不要、そのまま有効化
      this.enableMotionControl();
    } else {
      // Windows PC またはセンサー非搭載端末 — キーボード操作のみ
      console.log("DeviceMotion is not supported on this device (PC or no sensor).");
      const chk = document.getElementById('chk-use-tilt');
      if (chk) chk.checked = false;
      this.useTilt = false;
      narrator.speak("この端末は加速度センサーに対応していないため、キーボードで操作してください。");
    }
  }

  /**
   * DeviceMotion（加速度センサー）イベントリスナーを登録し、体移動操作を有効化します。
   */
  enableMotionControl() {
    this.useTilt = true;

    if (this.state !== STATE_MENU && !this.screens.play.classList.contains('hidden')) {
      const btnCalibrate = document.getElementById('btn-calibrate-tilt');
      if (btnCalibrate) btnCalibrate.classList.remove('hidden');
    }

    // 既存リスナーの重複登録を防ぐ
    if (this.handleMotionBound) {
      window.removeEventListener('devicemotion', this.handleMotionBound);
    }
    this.handleMotionBound = (e) => this.handleDeviceMotion(e);
    window.addEventListener('devicemotion', this.handleMotionBound);

    console.log("DeviceMotion (body movement) control successfully initialized.");
  }

  /**
   * DeviceMotionEvent を受け取り、横方向加速度をラケット速度に変換します。
   *
   * 座標系（端末を縦向き/横向きに関わらず統一）:
   *  - 縦向き (portrait)   : accelerationIncludingGravity.x が左右軸（符号反転）
   *  - 横向き90° (右が上)  : accelerationIncludingGravity.y が左右軸（符号そのまま）
   *  - 横向き-90° (左が上) : accelerationIncludingGravity.y が左右軸（符号反転）
   *
   *  - 上下逆 (180°)      : accelerationIncludingGravity.x が左右軸（符号そのまま）
   * デッドゾーン  : 開始 ±1.8 / 停止 ±1.2 m/s²（微細な手ブレを無視）
   * フルスケール  : ±8.0 m/s² でラケット最大速度
   *
   * @param {DeviceMotionEvent} event
   */
  handleDeviceMotion(event) {
    if (!this.useTilt) return;

    const accel = event.accelerationIncludingGravity;
    if (!accel) return;

    // 画面の向きに応じて左右加速度軸を選択
    const screenAngle = window.screen?.orientation?.angle;
    const angle = Number.isFinite(screenAngle) ? screenAngle
      : Number.isFinite(window.orientation) ? window.orientation : 0;
    const orientation = ((angle % 360) + 360) % 360;

    // 縦横の切り替え前の入力を、新しい左右軸へ持ち越さない。
    if (this.motionOrientation !== orientation) {
      this.motionOrientation = orientation;
      this.filteredMotionAccelX = 0;
      this.motionDirection = 0;
      this.motionSpeed = 0;
      this.tiltSpeed = 0;
      this.keys['ArrowLeft'] = false;
      this.keys['ArrowRight'] = false;
    }

    let rawX = 0;
    if (orientation === 90) {
      // 右が上になる横向き: Y軸が左右、左傾け時に左へ動く向き
      rawX = (accel.y || 0);
    } else if (orientation === 270) {
      // 左が上になる横向き: Y軸が左右
      rawX = -(accel.y || 0);
    } else if (orientation === 180) {
      rawX = (accel.x || 0);
    } else {
      // 通常の縦向き: 左側を下げると重力込みのX値は正になるため反転する。
      rawX = -(accel.x || 0);
    }

    this.motionAccelX = rawX;

    // センサー値を平滑化し、移動開始と停止に別の閾値を使う。
    // 閾値付近の微細な手ブレでラケットが左右に揺れ続けるのを防ぐ。
    this.filteredMotionAccelX += (rawX - this.filteredMotionAccelX) * MOTION_FILTER_ALPHA;
    const filteredX = this.filteredMotionAccelX;
    const maxAccel = 8.0;  // m/s²: これ以上でラケット最大速度

    if (this.motionDirection === 0) {
      if (Math.abs(filteredX) >= MOTION_START_DEADZONE) {
        this.motionDirection = filteredX < 0 ? -1 : 1;
      }
    } else if (Math.abs(filteredX) <= MOTION_STOP_DEADZONE) {
      this.motionDirection = 0;
    } else if (Math.abs(filteredX) >= MOTION_START_DEADZONE) {
      // 十分な逆方向入力が入った場合だけ方向を切り替える。
      this.motionDirection = filteredX < 0 ? -1 : 1;
    }

    let ratio = 0;
    if (this.motionDirection !== 0) {
      const effective = Math.max(0, Math.abs(filteredX) - MOTION_STOP_DEADZONE);
      const range = maxAccel - MOTION_STOP_DEADZONE;
      ratio = Math.min(effective / range, 1.0);
    }
    this.motionSpeed = ratio; // 0.0〜1.0
    this.tiltSpeed = ratio;   // updatePhysics の既存コードと互換

    // キー状態に反映（updatePhysics で keys['ArrowLeft/Right'] を参照しているため）
    if (this.motionDirection < 0) {
      // rawX < 0 → 左方向
      this.keys['ArrowLeft'] = true;
      this.keys['ArrowRight'] = false;
    } else if (this.motionDirection > 0) {
      this.keys['ArrowLeft'] = false;
      this.keys['ArrowRight'] = true;
    } else {
      // 停止閾値内 → 静止
      this.keys['ArrowLeft'] = false;
      this.keys['ArrowRight'] = false;
      this.motionSpeed = 0;
      this.tiltSpeed = 0;
    }
  }

  /**
   * ラケット位置を画面中央にリセットします。
   * 加速度ドリフト等でラケットが端に寄った場合のリカバリ用。
   */
  resetPaddlePosition() {
    const paddle = this.role === 1 ? this.p1 : this.p2;
    if (paddle) {
      paddle.x = (CANVAS_WIDTH - PADDLE_WIDTH) / 2;
      if (this.mode === 'online') {
        this.syncPaddlePosition(paddle.x);
      }
    }
    console.log("Paddle position reset to center.");
  }
}
