import { CANVAS_WIDTH, CANVAS_HEIGHT, PADDLE_WIDTH, PADDLE_HEIGHT, BALL_RADIUS, Y_NET, Y_DEFENSE_P1, Y_DEFENSE_P2 } from './constants.js?v=3.31.47';

// 画面描画：卓球台・ボール・ラケット・波紋（Canvas）
// GameEngine のメソッドとして game-engine.js で組み込まれる（this は GameEngine）。
export class RenderMethods {
  // 9. ビジュアル描画 (HTML5 Canvas)
  // ==========================================================================

  /**
   * 音の波紋エフェクトを追加します。
   */
  addRipple(x, y, type) {
    let color = '#fff';
    let maxRadius = 80;

    switch (type) {
      case 'hit':
        color = 'rgba(0, 240, 255, 0.6)';
        maxRadius = 100;
        break;
      case 'hit_p1':
        color = 'rgba(0, 240, 255, 0.8)';
        maxRadius = 180;
        break;
      case 'smash':
        color = 'rgba(255, 0, 127, 0.8)';
        maxRadius = 150;
        break;
      case 'wall':
        color = 'rgba(255, 170, 0, 0.5)';
        maxRadius = 70;
        break;
      case 'net':
        color = 'rgba(255, 49, 49, 0.6)';
        maxRadius = 90;
        break;
      case 'serve':
        color = 'rgba(57, 255, 20, 0.7)';
        maxRadius = 110;
        break;
      case 'swing':
        color = 'rgba(255, 255, 255, 0.45)';
        maxRadius = 65;
        break;
    }

    this.ripples.push({
      x: x,
      y: y,
      radius: 5,
      maxRadius: maxRadius,
      color: color,
      alpha: 1.0,
      speed: 3
    });
  }

  /**
   * Canvas上にゲーム画面を描画します。
   */
  draw() {
    const ctx = this.ctx;
    // Display preferences affect rendering only, in every difficulty.
    const contrast = document.documentElement?.dataset.contrast || 'default';
    const palettes = {
      default: { background: '#05070a', table: '#164854', line: '#ffffff',
        mesh: '#9bbac2', ball: '#ffffff', outline: '#05070a', p1: '#00f0ff', p2: '#ff9bc9' },
      'white-on-black': { background: '#000000', table: '#000000', line: '#ffffff',
        mesh: '#a0a0a0', ball: '#ffffff', outline: '#000000', p1: '#ffffff', p2: '#ffffff' },
      'black-on-white': { background: '#ffffff', table: '#ffffff', line: '#000000',
        mesh: '#606060', ball: '#000000', outline: '#ffffff', p1: '#000000', p2: '#000000' },
      'yellow-on-black': { background: '#000000', table: '#000000', line: '#ffff00',
        mesh: '#a0a000', ball: '#ffff00', outline: '#000000', p1: '#ffff00', p2: '#ffff00' }
    };
    const palette = palettes[contrast] || palettes.default;
    ctx.save();
    ctx.fillStyle = palette.background;
    ctx.fillRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
    ctx.fillStyle = palette.table;
    ctx.fillRect(10, 10, CANVAS_WIDTH - 20, CANVAS_HEIGHT - 20);
    ctx.strokeStyle = palette.line;
    ctx.lineWidth = 4;
    ctx.strokeRect(10, 10, CANVAS_WIDTH - 20, CANVAS_HEIGHT - 20);
    // Familiar table centre line; no guidance about where to return a shot.
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(CANVAS_WIDTH / 2, 10);
    ctx.lineTo(CANVAS_WIDTH / 2, CANVAS_HEIGHT - 10);
    ctx.stroke();

    // Keep the existing mesh and posts centred on the unchanged Y_NET.
    const meshTop = Y_NET - 10;
    const meshBottom = Y_NET + 10;
    ctx.fillStyle = palette.background;
    ctx.fillRect(10, meshTop, CANVAS_WIDTH - 20, meshBottom - meshTop);
    ctx.strokeStyle = palette.mesh;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 10; x <= CANVAS_WIDTH - 10; x += 8) {
      ctx.moveTo(x, meshTop);
      ctx.lineTo(x, meshBottom);
    }
    for (let y = meshTop; y <= meshBottom; y += 5) {
      ctx.moveTo(10, y);
      ctx.lineTo(CANVAS_WIDTH - 10, y);
    }
    ctx.stroke();
    // Solid tapes and posts remain visible without resolving the fine mesh.
    ctx.strokeStyle = palette.line;
    ctx.lineWidth = 3;
    ctx.strokeRect(10, meshTop, CANVAS_WIDTH - 20, meshBottom - meshTop);
    ctx.fillStyle = palette.line;
    for (const x of [10, CANVAS_WIDTH - 10]) {
      ctx.fillRect(x - 3, meshTop - 5, 6, meshBottom - meshTop + 10);
      ctx.fillRect(x - 6, meshBottom + 3, 12, 4);
    }


    // Numbered, outlined paddles: identification never depends on colour.
    ctx.font = 'bold 13px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const [player, y, color, label] of [
      [this.p1, Y_DEFENSE_P1 + 5, palette.p1, '1'],
      [this.p2, Y_DEFENSE_P2 - 20, palette.p2, '2']
    ]) {
      ctx.fillStyle = color;
      ctx.fillRect(player.x, y, PADDLE_WIDTH, PADDLE_HEIGHT);
      ctx.strokeStyle = palette.outline;
      ctx.lineWidth = 4;
      ctx.strokeRect(player.x, y, PADDLE_WIDTH, PADDLE_HEIGHT);
      ctx.strokeStyle = palette.line;
      ctx.lineWidth = 2;
      ctx.strokeRect(player.x, y, PADDLE_WIDTH, PADDLE_HEIGHT);
      ctx.fillStyle = palette.outline;
      ctx.fillText(label, player.x + PADDLE_WIDTH / 2, y + PADDLE_HEIGHT / 2);
    }

    if (this.ball.active) {
      // Only recorded past positions, at most four ghosts; no prediction.
      const trail = this.ballTrail || (this.ballTrail = []);
      const last = trail[trail.length - 1];
      if (!last || last.x !== this.ball.x || last.y !== this.ball.y) {
        trail.push({ x: this.ball.x, y: this.ball.y });
        if (trail.length > 5) trail.shift();
      }
      ctx.save();
      ctx.fillStyle = palette.ball;
      for (let i = 0; i < trail.length - 1; i++) {
        ctx.globalAlpha = 0.08 + 0.10 * i;
        ctx.beginPath();
        ctx.arc(trail[i].x, trail[i].y, BALL_RADIUS, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
      // A dark/light outer ring keeps the ball distinct even over white lines.
      ctx.fillStyle = palette.ball;
      ctx.strokeStyle = palette.outline;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(this.ball.x, this.ball.y, BALL_RADIUS, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    } else {
      this.ballTrail = [];
    }
    ctx.restore();
  }
}
