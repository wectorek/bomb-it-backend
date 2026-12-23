import {
  BONUS_DURATION_MS,
  FREEZE_DURATION_MS,
  HEDGE_REGROW_MS,
  RANGE_BONUS,
  SLOW_MULTIPLIER,
  SPEED_MULTIPLIER,
  BOMB_RANGE,
  BOMB_TIMER_MS,
} from "./config.js";

export const BONUS_IDS = [
  "immunity",
  "speed",
  "range",
  "grenade",
  "slow",
  "fragile",
  "freeze",
];

export const DEFAULT_SETTINGS = Object.freeze({
  zone: false,
  finale: false,
  finaleAfterSec: 0,
  finaleOnDuel: false,
  bombWarning: true,
  bombBlast: "cross",
  bombRange: 2,
  bombFuseSec: 1,
  bombCapacity: 1,
  hedge: false,
  hedgeRegrowSec: HEDGE_REGROW_MS / 1000,
  mode: "classic",
  botDifficulty: "normal",
  zoneCellSec: 20,
  playerSpeed: 1,
  rangeBonus: RANGE_BONUS,
  speedMultiplier: SPEED_MULTIPLIER,
  slowMultiplier: SLOW_MULTIPLIER,
  durationsSec: Object.freeze({
    immunity: BONUS_DURATION_MS / 1000,
    speed: BONUS_DURATION_MS / 1000,
    range: BONUS_DURATION_MS / 1000,
    slow: BONUS_DURATION_MS / 1000,
    fragile: BONUS_DURATION_MS / 1000,
    freeze: FREEZE_DURATION_MS / 1000,
  }),
  enabledBonuses: Object.freeze(Object.fromEntries(BONUS_IDS.map((id) => [id, true]))),
});

function finaleDelaySec(input, defaults) {
  if (input.finaleAfterSec != null) {
    const seconds = Math.round(num(input.finaleAfterSec, 0, 0, 600));
    if (seconds === 0) {
      return 0;
    }
    return Math.max(30, seconds);
  }
  if (input.finale === true) {
    return defaults.finaleAfterSec > 0 ? defaults.finaleAfterSec : 120;
  }
  return 0;
}

function num(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, n));
}

export function normalizeSettings(raw) {
  const input = raw && typeof raw === "object" ? raw : {};
  const d = DEFAULT_SETTINGS;
  const durationsSec = { ...d.durationsSec };
  const enabledBonuses = { ...d.enabledBonuses };
  const finaleAfterSec = finaleDelaySec(input, d);
  const finaleOnDuel = input.finaleOnDuel === true;
  return {
    zone: input.zone === true,
    finale: finaleAfterSec > 0 || finaleOnDuel,
    finaleAfterSec,
    finaleOnDuel,
    bombWarning: input.bombWarning !== false,
    bombBlast: input.bombBlast === "bomb" ? "bomb" : "cross",
    bombRange: Math.round(num(input.bombRange, d.bombRange ?? BOMB_RANGE, 1, 8)),
    bombFuseSec: Math.round(
      num(input.bombFuseSec, d.bombFuseSec ?? BOMB_TIMER_MS / 1000, 1, 10),
    ),
    bombCapacity: Math.round(num(input.bombCapacity, d.bombCapacity ?? 1, 1, 5)),
    hedge: input.hedge === true,
    hedgeRegrowSec: Math.round(
      num(input.hedgeRegrowSec, d.hedgeRegrowSec, 1, 30),
    ),
    mode: "classic",
    botDifficulty: d.botDifficulty,
    zoneCellSec: d.zoneCellSec,
    playerSpeed: d.playerSpeed,
    rangeBonus: d.rangeBonus,
    speedMultiplier: d.speedMultiplier,
    slowMultiplier: d.slowMultiplier,
    durationsSec,
    enabledBonuses,
  };
}
