export const BOMB_TIMER_MS = 1000;
export const BOMB_RANGE = 2;
export const EXPLOSION_DURATION_MS = 400;
export const STARTING_LIVES = 3;
export const BOT_MOVE_INTERVAL_MS = 300;
export const PLAYER_MOVE_INTERVAL_MS = BOT_MOVE_INTERVAL_MS;
export const BOARD_SIZE = 15;
export const BOT_COUNT = 3;
export const SEAT_COUNT = BOT_COUNT + 1;
export const SEAT_COLORS = ["blue", "red", "green", "purple"];
export const CHRISTMAS_ENDS_AT = Date.parse("2027-01-08T00:00:00+01:00");

export function cleanSkin(skin, now) {
  return skin === "christmas" && now < CHRISTMAS_ENDS_AT ? "christmas" : null;
}
export const GAME_TICK_MS = 50;

// Ułamek niszczalnych bloków, z których wypada bonus.
export const BONUS_WALL_CHANCE = 0.1;
export const SOLID_WALL_CHANCE = 0.22;
export const HEDGE_WALL_CHANCE = 0.34;
export const HEDGE_REGROW_MS = 8000;
export const HEDGE_RETRY_MS = 1000;

export const BOT_ENGAGE_DISTANCE = 4;

export const ZONE_CELL_MS = 20000;
export const ZONE_DAMAGE_MS = 5000;

export const BONUS_DURATION_MS = 10000;
export const NEGATIVE_BONUS_CHANCE = 0.2;
export const SPEED_MULTIPLIER = 0.6;
export const SLOW_MULTIPLIER = 1.6;
export const RANGE_BONUS = 2;
export const FREEZE_DURATION_MS = 3000;

export const GRENADE_THROW_DISTANCE = 2;
export const GRENADE_TIMER_MS = 2000;
export const GRENADE_FLIGHT_MS = 250;

// Napis toastu składa serwer, więc czas życia jest zasadą pokoju, nie zegarem przeglądarki.
export const TOAST_MS = 1500;
