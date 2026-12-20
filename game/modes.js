import { ZONE_CELL_MS } from "./config.js";
import { isOutsideSafe } from "./zone.js";

const COUNTDOWN_MS = 3000;
const BOMB_PREVIEW_MS = 700;

export { COUNTDOWN_MS, BOMB_PREVIEW_MS };

export function zoneCellMs(settings) {
  const sec = settings?.zoneCellSec;
  if (typeof sec === "number" && Number.isFinite(sec)) {
    return sec * 1000;
  }
  return ZONE_CELL_MS;
}

export function millisToNextZoneRing(zoneStartedAt, now, settings) {
  if (zoneStartedAt == null) {
    return null;
  }
  const cellMs = zoneCellMs(settings);
  const elapsed = Math.max(0, now - zoneStartedAt);
  const intoCell = elapsed % cellMs;
  return cellMs - intoCell;
}

export function isFrozen(state, now) {
  return (
    state.countdownUntil != null &&
    typeof state.countdownUntil === "number" &&
    now < state.countdownUntil
  );
}

export function isHazardPosition(position, hazards) {
  if (!position) {
    return false;
  }
  return hazards.some(
    (cell) => cell.row === position.row && cell.col === position.col,
  );
}

export function isZoneThreat(position, half, boardSize) {
  if (half == null || !position) {
    return false;
  }
  return isOutsideSafe(position, half, boardSize);
}
