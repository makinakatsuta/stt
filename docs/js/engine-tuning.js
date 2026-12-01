import { CANVAS_WIDTH, PADDLE_WIDTH, BALL_RADIUS, Y_DEFENSE_P1, Y_DEFENSE_P2 } from './constants.js?v=3.31.47';

// ゲームバランスの調整値と、物理計算で共通に使う関数。
// 値は tests/fixtures のバランス記録と main_wasm.go の共有パラメーターで保護されている。

// Each return uses the incoming ball speed, so the rally naturally accelerates.
const EASY_RALLY_ACCELERATION = 1.01;
const STANDARD_RALLY_ACCELERATION = 1.02;
const HARD_RALLY_ACCELERATION = 1.03;
const EASY_RALLY_MAX_SPEED = 8;
const STANDARD_RALLY_MAX_SPEED = 13;
const HARD_RALLY_MAX_SPEED = 14;
const GAME_TIME_LIMIT_MS = 10 * 60 * 1000;
const EXPEDITE_RETURN_LIMIT = 7;
// Easy keeps its beginner-friendly serve and rally style, but the CPU is
// tuned 7% stronger than before.
const EASY_CPU_DIFFICULTY_FACTOR = 1.07;
const EASY_CPU_RETURN_CHANCE = 0.90;
const EASY_RALLY_RETURN_LIMIT = 8;
// Normal and Hard share responsive player movement.
const NORMAL_PADDLE_SPEED = 11;
const NORMAL_CPU_SPEED = 4.4;
const HARD_CPU_SPEED = 6.2;
const HARD_DIFFICULTY_FACTOR = 0.9;
// CPU acceptance is wider; online keeps its existing boundaries.
const NORMAL_HIT_ZONE = 120;
const HARD_HIT_ZONE = 110;
const NORMAL_PADDLE_MARGIN = 50;
const HARD_PADDLE_MARGIN = 55; // Includes BALL_RADIUS.
const ONLINE_HIT_ZONE = 90;
const ONLINE_PADDLE_MARGIN = 35;
const NORMAL_RETURN_MAX_SPEED = 6.5;
const NORMAL_OUT_SPEED = 13;
const NORMAL_SERVE_SPEED_FACTOR = 1.10;
const NORMAL_FAST_SERVE_CHANCE = 0.15;
const NORMAL_FAST_SERVE_VY_MIN = 8.5;
const NORMAL_FAST_SERVE_VY_MAX = 9.5;
const HARD_FAST_SERVE_CHANCE = 0.25;
// Easy serves remain deliberately slow and drift left or right.
const EASY_SERVE_VY_MIN = 3.2;
const EASY_SERVE_VY_MAX = 4.5;
const EASY_SERVE_VX_MIN = 0.65;
const EASY_SERVE_VX_MAX = 0.85;
const EASY_SERVE_SPEED_FACTOR = 1.03;
const EASY_SIDE_OUT_CHANCE = 0.10;
const NORMAL_SIDE_OUT_CHANCE = 0.15;
const HARD_SIDE_OUT_CHANCE = 0.20;
const TABLE_LEFT = 10;
const TABLE_RIGHT = CANVAS_WIDTH - 10;
// Distance from the center line toward the receiving area's outer edge.
// Keep the whole ball inside the table and on its intended side of the line.
const PLAYER_SERVE_TARGET_RATIOS = Object.freeze([0.90, 0.50, 0.10]);

function playerServeTargetX(type, serverCenterX) {
  const centerX = CANVAS_WIDTH / 2;
  const direction = serverCenterX >= centerX ? -1 : 1;
  const outerDistance = centerX - TABLE_LEFT;
  const distance = Math.max(BALL_RADIUS, Math.min(outerDistance - BALL_RADIUS,
    outerDistance * PLAYER_SERVE_TARGET_RATIOS[type - 1]));
  return centerX + direction * distance;
}

const PADDLE_MIN_X = TABLE_LEFT;
const PADDLE_MAX_X = TABLE_RIGHT - PADDLE_WIDTH;
// DeviceMotion input is smoothed and uses hysteresis so small hand tremors
// do not repeatedly start and stop the paddle near the movement threshold.
const MOTION_FILTER_ALPHA = 0.25;
const MOTION_START_DEADZONE = 1.8;
const MOTION_STOP_DEADZONE = 1.2;

function calculateRallyReturnVelocity(vx, vy, relativeHitPos, difficulty, direction) {
  const incomingSpeed = Math.hypot(vx, vy);
  const acceleration = difficulty === 'easy' ? EASY_RALLY_ACCELERATION
    : difficulty === 'hard' ? HARD_RALLY_ACCELERATION : STANDARD_RALLY_ACCELERATION;
  const maxSpeed = difficulty === 'easy' ? EASY_RALLY_MAX_SPEED
    : difficulty === 'hard' ? HARD_RALLY_MAX_SPEED : STANDARD_RALLY_MAX_SPEED;
  const targetSpeed = Math.min(incomingSpeed * acceleration, maxSpeed);
  const horizontalRatio = Math.max(-0.25, Math.min(0.25, relativeHitPos * 0.25));
  const outVx = targetSpeed * horizontalRatio;
  const outVy = direction * Math.sqrt(Math.max(0, targetSpeed * targetSpeed - outVx * outVx));
  return { vx: outVx, vy: outVy };
}

function predictedBallX(x, y, vx, vy, defenseY) {
  if (Math.abs(vy) < 0.01) return x;
  const frames = Math.max(0, (defenseY - y) / vy);
  const span = CANVAS_WIDTH - 2 * BALL_RADIUS;
  let reflected = ((x + vx * frames - BALL_RADIUS) % (2 * span) + 2 * span) % (2 * span);
  if (reflected > span) reflected = 2 * span - reflected;
  return BALL_RADIUS + reflected;
}

function normalCpuVelocity(ball, direction) {
  const dy = Y_DEFENSE_P1 - Y_DEFENSE_P2;
  const dx = ball.normalTargetX - ball.x;
  const scale = ball.normalSpeed / Math.hypot(dx, dy);
  return { vx: dx * scale, vy: direction * dy * scale };
}

export { EASY_RALLY_ACCELERATION, STANDARD_RALLY_ACCELERATION, HARD_RALLY_ACCELERATION, EASY_RALLY_MAX_SPEED, STANDARD_RALLY_MAX_SPEED, HARD_RALLY_MAX_SPEED, GAME_TIME_LIMIT_MS, EXPEDITE_RETURN_LIMIT, EASY_CPU_DIFFICULTY_FACTOR, EASY_CPU_RETURN_CHANCE, EASY_RALLY_RETURN_LIMIT, NORMAL_PADDLE_SPEED, NORMAL_CPU_SPEED, HARD_CPU_SPEED, HARD_DIFFICULTY_FACTOR, NORMAL_HIT_ZONE, HARD_HIT_ZONE, NORMAL_PADDLE_MARGIN, HARD_PADDLE_MARGIN, ONLINE_HIT_ZONE, ONLINE_PADDLE_MARGIN, NORMAL_RETURN_MAX_SPEED, NORMAL_OUT_SPEED, NORMAL_SERVE_SPEED_FACTOR, NORMAL_FAST_SERVE_CHANCE, NORMAL_FAST_SERVE_VY_MIN, NORMAL_FAST_SERVE_VY_MAX, HARD_FAST_SERVE_CHANCE, EASY_SERVE_VY_MIN, EASY_SERVE_VY_MAX, EASY_SERVE_VX_MIN, EASY_SERVE_VX_MAX, EASY_SERVE_SPEED_FACTOR, EASY_SIDE_OUT_CHANCE, NORMAL_SIDE_OUT_CHANCE, HARD_SIDE_OUT_CHANCE, TABLE_LEFT, TABLE_RIGHT, PLAYER_SERVE_TARGET_RATIOS, playerServeTargetX, PADDLE_MIN_X, PADDLE_MAX_X, MOTION_FILTER_ALPHA, MOTION_START_DEADZONE, MOTION_STOP_DEADZONE, calculateRallyReturnVelocity, predictedBallX, normalCpuVelocity };
