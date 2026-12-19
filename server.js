import { execFile } from "node:child_process";
import { randomInt } from "node:crypto";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { WebSocketServer, WebSocket } from "ws";
import { initialStats } from "./game/actors.js";
import { createMatch } from "./game/createMatch.js";
import { normalizeSettings } from "./game/settings.js";
import {
  GAME_TICK_MS,
  PLAYER_MOVE_INTERVAL_MS,
  SEAT_COLORS,
  SEAT_COUNT,
  STARTING_LIVES,
} from "./game/config.js";
import { hashSeed } from "./game/rng.js";
import { snapshot } from "./game/snapshot.js";
import { isFrozen } from "./game/modes.js";
import { step } from "./game/step.js";
import { unitDirection } from "./game/playerMovement.js";

export const DEFAULT_HOST = "0.0.0.0";
export const DEFAULT_PORT = 8787;

const execFileAsync = promisify(execFile);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function listenerPids(port) {
  if (process.platform === "win32") {
    const { stdout } = await execFileAsync("netstat", ["-ano", "-p", "tcp"], {
      windowsHide: true,
    });
    const pids = new Set();
    for (const line of stdout.split(/\r?\n/)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 5 || parts[0] !== "TCP" || parts[3] !== "LISTENING") {
        continue;
      }
      const local = parts[1];
      const localPort = Number(local.slice(local.lastIndexOf(":") + 1));
      if (localPort === port) {
        pids.add(Number(parts[4]));
      }
    }
    return [...pids].filter((pid) => pid > 0 && pid !== process.pid);
  }

  try {
    const { stdout } = await execFileAsync("lsof", [
      "-nP",
      `-iTCP:${port}`,
      "-sTCP:LISTEN",
      "-t",
    ]);
    return stdout
      .split(/\s+/)
      .map(Number)
      .filter((pid) => pid > 0 && pid !== process.pid);
  } catch {
    return [];
  }
}

async function commandLine(pid) {
  if (process.platform === "win32") {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
      ],
      { windowsHide: true },
    );
    return stdout;
  }
  const { stdout } = await execFileAsync("ps", ["-p", String(pid), "-o", "args="]);
  return stdout;
}

function isThisServer(command) {
  return /node(?:\.exe)?/i.test(command) && /server\.js/.test(command);
}

async function stopPreviousServer(port) {
  const pids = await listenerPids(port);
  let stopped = false;
  for (const pid of pids) {
    let command = "";
    try {
      command = await commandLine(pid);
    } catch {
      continue;
    }
    if (!isThisServer(command)) {
      continue;
    }
    if (process.platform === "win32") {
      await execFileAsync("taskkill", ["/PID", String(pid), "/F"], { windowsHide: true });
    } else {
      process.kill(pid, "SIGTERM");
    }
    console.log(`Zatrzymano poprzedni serwer (pid ${pid}) na porcie ${port}`);
    stopped = true;
  }
  if (stopped) {
    await sleep(300);
  }
  return stopped;
}

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const recentLogs = [];
let logToConsole = true;

function serverLog(event, fields = {}) {
  const entry = { t: new Date().toISOString(), event, ...fields };
  recentLogs.push(entry);
  if (recentLogs.length > 50) {
    recentLogs.shift();
  }
  if (!logToConsole) {
    return;
  }
  const extra = Object.entries(fields)
    .filter(([, value]) => value != null && value !== "")
    .map(([key, value]) => `${key}=${value}`)
    .join(" ");
  console.log(`[bomb-it] ${entry.t} ${event}${extra ? ` ${extra}` : ""}`);
}
const EMPTY_ENDED_MS = 30_000;
const EMPTY_PLAYING_MS = 10 * 60_000;
const REJOIN_GRACE_MS = 25_000;

const rooms = new Map();

export function cleanNick(nick) {
  if (typeof nick !== "string") {
    return "Ty";
  }
  const trimmed = nick.replace(/\s+/g, " ").trim().slice(0, 16);
  return trimmed || "Ty";
}

function roomExtras(room) {
  return {
    sessionWins: room.sessionWins ?? {},
    sessionScores: room.sessionScores ?? {},
  };
}

function recordSessionResults(room, state) {
  if (!state?.outcomes || state.status === "playing") {
    return;
  }
  room.sessionWins ??= {};
  room.sessionScores ??= {};
  const mode = state.modeEffective ?? "classic";
  for (const [id, result] of Object.entries(state.outcomes)) {
    if (result === "win") {
      room.sessionWins[id] = (room.sessionWins[id] ?? 0) + 1;
    }
  }
  if (mode === "hill") {
    for (const actor of state.actors ?? []) {
      room.sessionScores[actor.id] =
        (room.sessionScores[actor.id] ?? 0) + (actor.score ?? 0);
    }
  }
}

export function noteInput(conn, message) {
  if (!message || typeof message.seq !== "number" || message.seq <= conn.lastSeq) {
    return false;
  }
  conn.lastSeq = message.seq;
  conn.direction = unitDirection(message.direction);
  if (message.action === "bomb") {
    conn.pendingAction = "bomb";
  }
  return true;
}

function send(conn, payload) {
  if (!conn.ws || conn.ws.readyState !== WebSocket.OPEN) {
    return;
  }
  conn.ws.send(JSON.stringify(payload));
}

function makeToken() {
  let token = "";
  for (let index = 0; index < 24; index += 1) {
    token += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  }
  return token;
}

function clearAway(seat) {
  if (!seat) {
    return;
  }
  if (seat.awayTimer) {
    clearTimeout(seat.awayTimer);
    seat.awayTimer = null;
  }
  seat.awayUntil = null;
}

function holdSeat(room, id, now) {
  const seat = room.seats.find((item) => item.id === id);
  if (!seat) {
    return;
  }
  seat.awayUntil = now + REJOIN_GRACE_MS;
  if (seat.awayTimer) {
    clearTimeout(seat.awayTimer);
  }
  seat.awayTimer = setTimeout(() => {
    seat.awayTimer = null;
    if (!seat.awayUntil || Date.now() < seat.awayUntil) {
      return;
    }
    if (rooms.get(room.code) !== room) {
      return;
    }
    if (room.conns.some((conn) => conn.you === id)) {
      return;
    }
    dropPlayer(room, id);
    if (rooms.get(room.code) !== room) {
      return;
    }
    if (room.conns.length === 0) {
      scheduleExpiry(room);
    } else {
      broadcast(room, Date.now());
    }
  }, REJOIN_GRACE_MS);
}

function withAway(body, room) {
  const awayIds = new Set(
    room.seats.filter((seat) => seat.awayUntil).map((seat) => seat.id),
  );
  if (awayIds.size === 0) {
    return body;
  }
  return {
    ...body,
    actors: body.actors.map((actor) =>
      awayIds.has(actor.id) ? { ...actor, away: true } : actor,
    ),
  };
}

function makeCode() {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    let code = "";
    for (let index = 0; index < 4; index += 1) {
      code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    }
    if (!rooms.has(code)) {
      return code;
    }
  }
  throw new Error("Nie udało się wylosować kodu pokoju");
}

function stopTick(room) {
  if (room.timer) {
    clearInterval(room.timer);
    room.timer = null;
  }
}

function destroyRoom(room) {
  stopTick(room);
  if (room.expire) {
    clearTimeout(room.expire);
    room.expire = null;
  }
  for (const seat of room.seats) {
    clearAway(seat);
  }
  for (const conn of [...room.conns]) {
    send(conn, { type: "bye" });
    conn.room = null;
    conn.you = null;
    try {
      conn.ws.close();
    } catch {
      // Gniazdo mogło już być zamknięte.
    }
  }
  room.conns = [];
  rooms.delete(room.code);
}

function scheduleExpiry(room) {
  if (room.expire) {
    clearTimeout(room.expire);
  }
  const playing = room.state?.status === "playing";
  room.expire = setTimeout(() => {
    if (room.conns.length === 0 && rooms.get(room.code) === room) {
      destroyRoom(room);
    }
  }, playing ? EMPTY_PLAYING_MS : EMPTY_ENDED_MS);
}

function lobbySnapshot(room, you, now) {
  return {
    roomId: room.code,
    you,
    status: "lobby",
    startedAt: null,
    serverNow: now,
    zone: null,
    fillBots: room.fillBots === true,
    actors: room.seats.map((seat) => ({
      id: seat.id,
      kind: "player",
      color: seat.color,
      name: seat.name,
      position: null,
      facing: "down",
      lives: STARTING_LIVES,
      alive: true,
      moveIntervalMs: PLAYER_MOVE_INTERVAL_MS,
      effects: [],
      stats: initialStats(),
    })),
    walls: [],
    bonuses: [],
    bombs: [],
    explosions: [],
    toasts: [],
  };
}

function broadcast(room, now) {
  const extras = roomExtras(room);
  for (const conn of room.conns) {
    const body = room.state
      ? snapshot(room.state, {
          roomId: room.code,
          you: conn.you,
          now,
          roomExtras: extras,
        })
      : lobbySnapshot(room, conn.you, now);
    send(conn, {
      type: "state",
      ...withAway(body, room),
      host: room.hostId,
      ready: [...room.ready],
      fillBots: room.fillBots === true,
      settings: room.settings,
      sessionWins: extras.sessionWins,
      sessionScores: extras.sessionScores,
    });
  }
}

function pullInput(room, actorId, state, now) {
  const conns = room.conns.filter((conn) => conn.you === actorId);
  const chosen = conns[conns.length - 1] ?? null;
  let action = null;
  for (const conn of conns) {
    if (conn.pendingAction) {
      action = conn.pendingAction;
    }
  }
  const frozen = state ? isFrozen(state, now) : false;
  if (action && !frozen) {
    for (const conn of conns) {
      conn.pendingAction = null;
    }
  }
  return {
    actorId,
    direction: frozen ? null : (chosen?.direction ?? null),
    action: frozen ? null : action,
  };
}

function tick(room, now) {
  if (!room.state || room.state.status !== "playing") {
    stopTick(room);
    if (room.conns.length === 0) {
      scheduleExpiry(room);
    }
    return;
  }

  const inputs = room.state.actors
    .filter((actor) => actor.kind === "player")
    .map((actor) => pullInput(room, actor.id, room.state, now));
  const next = step(room.state, inputs, now);
  const changed = JSON.stringify(next) !== JSON.stringify(room.state);
  room.state = next;
  const inCountdown =
    next.countdownUntil != null && now < next.countdownUntil;
  if (changed || next.zone || inCountdown) {
    broadcast(room, now);
  }
  if (next.status !== "playing") {
    recordSessionResults(room, next);
    stopTick(room);
    if (room.conns.length === 0) {
      scheduleExpiry(room);
    }
  }
}

function ensureTick(room) {
  if (room.timer || room.state?.status !== "playing") {
    return;
  }
  room.timer = setInterval(() => tick(room, Date.now()), GAME_TICK_MS);
}

function beginMatch(room, now) {
  const humans = room.seats.map((seat) => ({
    id: seat.id,
    kind: "player",
    name: seat.name,
    color: seat.color,
  }));
  room.ready.clear();
  room.round += 1;
  room.state = createMatch({
    zone: room.zone,
    settings: room.settings,
    humans,
    fillBots: room.fillBots === true,
    botCount: room.botCount,
    seed: hashSeed(`${room.code}:${room.round}:${now}`),
    now,
  });
  room.roster = room.state.actors.map((actor) => ({
    id: actor.id,
    kind: actor.kind,
    name: actor.name,
    color: actor.color,
  }));
  for (const conn of room.conns) {
    conn.pendingAction = null;
    conn.lastSeq = 0;
  }
  if (room.expire) {
    clearTimeout(room.expire);
    room.expire = null;
  }
  ensureTick(room);
  broadcast(room, now);
}

function addHuman(room, name, wanted) {
  if (room.seats.length >= SEAT_COUNT) {
    return null;
  }
  const used = new Set(room.seats.map((seat) => seat.color));
  const color =
    (SEAT_COLORS.includes(wanted) && !used.has(wanted) ? wanted : null) ??
    SEAT_COLORS.find((entry) => !used.has(entry)) ??
    SEAT_COLORS[room.seats.length % SEAT_COLORS.length];
  const seat = {
    id: `p${room.nextSeat}`,
    name,
    color,
    token: makeToken(),
    awayUntil: null,
    awayTimer: null,
  };
  room.nextSeat += 1;
  room.seats.push(seat);
  return seat;
}

function humansOf(room) {
  if (room.state) {
    return room.state.actors
      .filter((actor) => actor.kind === "player")
      .map((actor) => ({ id: actor.id, name: actor.name }));
  }
  return room.seats.map((seat) => ({ id: seat.id, name: seat.name }));
}

function claimYou(room, nick) {
  const away = new Set(
    room.seats.filter((seat) => seat.awayUntil).map((seat) => seat.id),
  );
  const people = humansOf(room).filter((person) => !away.has(person.id));
  if (room.state) {
    if (people.length === 1 && away.size === 0) {
      return people[0].id;
    }
    return people.find((person) => person.name === nick)?.id ?? null;
  }
  const existing = people.find((person) => person.name === nick);
  if (existing) {
    return existing.id;
  }
  return addHuman(room, nick)?.id ?? null;
}

// Gracz, który wyszedł, znika z pokoju i z planszy. Host przechodzi na losowego gracza.
function dropPlayer(room, id) {
  const hadHumans = room.seats.length;
  clearAway(room.seats.find((seat) => seat.id === id));
  room.seats = room.seats.filter((seat) => seat.id !== id);
  room.ready.delete(id);
  if (room.state) {
    const actors = room.state.actors.filter((actor) => actor.id !== id);
    room.state = { ...room.state, actors };
    if (room.state.status === "playing" && hadHumans >= 2) {
      const humans = actors.filter((actor) => actor.kind === "player");
      const bots = actors.filter((actor) => actor.kind === "bot");
      if (humans.length === 1 && bots.length === 0) {
        room.state = {
          ...room.state,
          status: "ended",
          outcomes: { [humans[0].id]: "win" },
        };
        stopTick(room);
      }
    }
  }
  if (room.hostId === id) {
    const connected = room.seats.filter((seat) =>
      room.conns.some((conn) => conn.you === seat.id),
    );
    const pool = connected.length > 0 ? connected : room.seats;
    room.hostId = pool.length
      ? pool[randomInt(pool.length)].id
      : null;
  }
}

function removeConn(room, conn, now, mode = "drop") {
  room.conns = room.conns.filter((item) => item !== conn);
  const stillThere = room.conns.some((item) => item.you === conn.you);
  if (!stillThere && conn.you) {
    if (mode === "hold") {
      holdSeat(room, conn.you, now);
    } else {
      dropPlayer(room, conn.you);
    }
  }
  if (room.conns.length === 0) {
    scheduleExpiry(room);
  }
}

function bind(room, conn, you) {
  if (conn.room && conn.room !== room) {
    removeConn(conn.room, conn, Date.now(), "drop");
  }
  conn.room = room;
  conn.you = you;
  conn.direction = null;
  conn.pendingAction = null;
  conn.lastSeq = 0;
  clearAway(room.seats.find((seat) => seat.id === you));
  if (!room.conns.includes(conn)) {
    room.conns.push(conn);
  }
  if (room.expire) {
    clearTimeout(room.expire);
    room.expire = null;
  }
}

function welcome(conn) {
  const seat = conn.room.seats.find((item) => item.id === conn.you);
  send(conn, {
    type: "welcome",
    roomId: conn.room.code,
    code: conn.room.code,
    you: conn.you,
    token: seat?.token ?? null,
  });
}

function leave(conn, now, mode = "drop") {
  const room = conn.room;
  if (!room) {
    return;
  }
  const you = conn.you;
  removeConn(room, conn, now, mode);
  conn.room = null;
  conn.you = null;
  conn.direction = null;
  conn.pendingAction = null;
  if (rooms.get(room.code) === room && room.conns.length > 0) {
    broadcast(room, now);
  }
  return you;
}

function onCreate(conn, message, now) {
  leave(conn, now);
  const code = makeCode();
  const room = {
    code,
    zone: Boolean(message.zone || message.settings?.zone),
    settings: normalizeSettings({
      ...message.settings,
      zone: Boolean(message.zone || message.settings?.zone),
    }),
    fillBots: message.fillBots === true,
    botCount: Number.isInteger(message.botCount)
      ? Math.min(3, Math.max(1, message.botCount))
      : null,
    seats: [],
    hostId: null,
    ready: new Set(),
    nextSeat: 1,
    roster: null,
    state: null,
    conns: [],
    timer: null,
    expire: null,
    round: 0,
    sessionWins: {},
    sessionScores: {},
  };
  rooms.set(code, room);
  const seat = addHuman(room, cleanNick(message.nick), message.color);
  room.hostId = seat.id;
  bind(room, conn, seat.id);
  welcome(conn);
  if (message.fillBots === true && message.lobby !== true) {
    beginMatch(room, now);
    return;
  }
  broadcast(room, now);
}

function onJoin(conn, message, now) {
  const code =
    typeof message.code === "string" ? message.code.trim().toUpperCase() : "";
  const room = rooms.get(code);
  if (!room) {
    send(conn, { type: "error", message: "Nie ma takiego pokoju." });
    return;
  }
  const token = typeof message.token === "string" ? message.token : "";
  if (token) {
    const seat = room.seats.find((item) => item.token === token);
    if (!seat) {
      send(conn, { type: "error", message: "Twoje miejsce w tym pokoju wygasło." });
      return;
    }
    leave(conn, now, "drop");
    bind(room, conn, seat.id);
    welcome(conn);
    broadcast(room, now);
    return;
  }
  const you = claimYou(room, cleanNick(message.nick));
  if (!you) {
    send(conn, { type: "error", message: "Brak wolnego miejsca w tym pokoju." });
    return;
  }
  leave(conn, now);
  bind(room, conn, you);
  welcome(conn);
  broadcast(room, now);
}

function isHost(conn) {
  return Boolean(conn.room) && conn.room.hostId === conn.you;
}

function betweenRounds(room) {
  return !room.state || room.state.status !== "playing";
}

function onSettings(conn, message, now) {
  const room = conn.room;
  if (!room || !isHost(conn) || !betweenRounds(room)) {
    return;
  }
  if (typeof message.fillBots === "boolean") {
    room.fillBots = message.fillBots;
  }
  if (message.settings && typeof message.settings === "object") {
    room.settings = normalizeSettings(message.settings);
    room.zone = room.settings.zone;
  }
  broadcast(room, now);
}

function onReady(conn, message, now) {
  const room = conn.room;
  if (!room || !room.state || room.state.status === "playing") {
    return;
  }
  if (!room.seats.some((seat) => seat.id === conn.you)) {
    return;
  }
  if (message.ready === false) {
    room.ready.delete(conn.you);
  } else {
    room.ready.add(conn.you);
  }
  broadcast(room, now);
}

function onTransferHost(conn, message, now) {
  const room = conn.room;
  if (!room || !isHost(conn)) {
    return;
  }
  const target = room.seats.find(
    (seat) =>
      seat.id === message.to && room.conns.some((item) => item.you === seat.id),
  );
  if (!target) {
    return;
  }
  room.hostId = target.id;
  broadcast(room, now);
}

function onRestart(conn, now) {
  if (!conn.room) {
    send(conn, { type: "error", message: "Najpierw wejdź do pokoju." });
    return;
  }
  const room = conn.room;
  if (!isHost(conn)) {
    return;
  }
  if (room.state && room.state.status === "playing" && room.seats.length > 1) {
    return;
  }
  if (room.state && room.state.status !== "playing") {
    const others = room.seats.filter((seat) => seat.id !== room.hostId);
    if (!others.every((seat) => room.ready.has(seat.id))) {
      return;
    }
  }
  beginMatch(room, now);
}

function onInput(conn, message) {
  if (!conn.room || !conn.you) {
    return;
  }
  noteInput(conn, message);
}

function onKick(conn, message, now) {
  const room = conn.room;
  if (!room || !isHost(conn) || !betweenRounds(room)) {
    return;
  }
  const id = typeof message.id === "string" ? message.id : "";
  if (!id || id === conn.you || !room.seats.some((seat) => seat.id === id)) {
    return;
  }
  const targets = room.conns.filter((item) => item.you === id);
  room.conns = room.conns.filter((item) => item.you !== id);
  dropPlayer(room, id);
  for (const target of targets) {
    send(target, { type: "error", message: "Gospodarz usunął cię z pokoju." });
    target.room = null;
    target.you = null;
    target.direction = null;
    target.pendingAction = null;
    try {
      target.ws.close();
    } catch {
      // Już zamknięte.
    }
  }
  if (rooms.get(room.code) === room) {
    broadcast(room, now);
  }
}

function onLeave(conn, now) {
  leave(conn, now);
  try {
    conn.ws.close();
  } catch {
    // Już zamknięte.
  }
}

function handleMessage(conn, message, now) {
  if (!message || typeof message !== "object") {
    serverLog("ws-bad", { you: conn.you });
    return;
  }
  if (message.type === "ping") {
    send(conn, {
      type: "pong",
      t: typeof message.t === "number" ? message.t : null,
      serverNow: now,
    });
    return;
  }
  if (message.type !== "input") {
    serverLog("ws-message", {
      type: message.type ?? "?",
      you: conn.you,
      room: conn.room?.id,
    });
  }
  if (message.type === "create") {
    onCreate(conn, message, now);
  } else if (message.type === "join") {
    onJoin(conn, message, now);
  } else if (message.type === "input") {
    onInput(conn, message);
  } else if (message.type === "ready") {
    onReady(conn, message, now);
  } else if (message.type === "transferHost") {
    onTransferHost(conn, message, now);
  } else if (message.type === "kick") {
    onKick(conn, message, now);
  } else if (message.type === "settings") {
    onSettings(conn, message, now);
  } else if (message.type === "restart" || message.type === "start") {
    onRestart(conn, now);
  } else if (message.type === "leave") {
    onLeave(conn, now);
  }
}

export async function startServer({
  port = DEFAULT_PORT,
  host = DEFAULT_HOST,
  silent = false,
} = {}) {
  logToConsole = !silent;
  const httpServer = http.createServer((request, response) => {
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (request.method === "GET" && (pathname === "/" || pathname === "/health")) {
      response.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "no-store",
      });
      response.end(
        JSON.stringify({
          ok: true,
          time: Date.now(),
          logs: recentLogs,
        }),
      );
      return;
    }
    response.writeHead(404, { "Access-Control-Allow-Origin": "*" });
    response.end();
  });
  const wss = new WebSocketServer({
    server: httpServer,
    perMessageDeflate: false,
  });

  wss.on("error", () => {
    // Błąd nasłuchu obsługuje httpServer.
  });

  wss.on("connection", (ws, request) => {
    const conn = {
      ws,
      room: null,
      you: null,
      lastSeq: 0,
      direction: null,
      pendingAction: null,
    };
    serverLog("ws-open", { ip: request.socket?.remoteAddress });
    try {
      ws._socket?.setNoDelay?.(true);
    } catch {
      // Starsze gniazdo bez setNoDelay i tak działa.
    }
    ws.on("message", (raw) => {
      let message;
      try {
        message = JSON.parse(String(raw));
      } catch {
        serverLog("ws-bad", { reason: "json" });
        return;
      }
      handleMessage(conn, message, Date.now());
    });
    ws.on("close", () => {
      serverLog("ws-close", { you: conn.you, room: conn.room?.code });
      leave(conn, Date.now(), "hold");
    });
  });

  await stopPreviousServer(port);

  return new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    httpServer.once("error", onError);
    httpServer.listen(port, host, () => {
      httpServer.off("error", onError);
      const address = httpServer.address();
      const actualPort = typeof address === "object" && address ? address.port : port;
      serverLog("listen", { host, port: actualPort });
      resolve({
        host,
        port: actualPort,
        async close() {
          for (const room of [...rooms.values()]) {
            destroyRoom(room);
          }
          rooms.clear();
          await new Promise((done) => wss.close(() => done()));
          if (httpServer.listening) {
            await new Promise((done) => httpServer.close(() => done()));
          }
        },
      });
    });
  });
}

const isDirect =
  process.argv[1] &&
  path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);

if (isDirect) {
  startServer({
    port: Number(process.env.PORT) || DEFAULT_PORT,
    host: process.env.HOST || DEFAULT_HOST,
  }).catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
