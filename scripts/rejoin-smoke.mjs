import assert from "node:assert/strict";
import { WebSocket } from "ws";
import { startServer } from "../server.js";

function connect(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const queue = [];
    let wait = null;
    ws.on("message", (raw) => {
      const message = JSON.parse(String(raw));
      if (wait) {
        const next = wait;
        wait = null;
        next(message);
        return;
      }
      queue.push(message);
    });
    ws.on("error", reject);
    ws.on("open", () => {
      resolve({
        ws,
        send(payload) {
          ws.send(JSON.stringify(payload));
        },
        next() {
          if (queue.length) {
            return Promise.resolve(queue.shift());
          }
          return new Promise((done) => {
            wait = done;
          });
        },
      });
    });
  });
}

async function until(client, predicate) {
  const started = Date.now();
  while (Date.now() - started < 4000) {
    const message = await client.next();
    if (predicate(message)) {
      return message;
    }
  }
  throw new Error("timeout");
}

const server = await startServer({ port: 0, host: "127.0.0.1", silent: true });
const clients = [];
try {
  const host = await connect(server.port);
  clients.push(host);
  host.send({ type: "create", nick: "Ala", lobby: true, fillBots: false });
  const welcome = await until(host, (message) => message.type === "welcome");
  assert.equal(typeof welcome.token, "string");
  assert.equal(welcome.token.length, 24);
  const lobby = await until(host, (message) => message.type === "state");
  assert.equal(lobby.actors.length, 1);

  const guest = await connect(server.port);
  clients.push(guest);
  guest.send({ type: "join", code: welcome.code, nick: "Ola" });
  const guestWelcome = await until(guest, (message) => message.type === "welcome");
  const seated = await until(
    host,
    (message) => message.type === "state" && message.actors.length === 2,
  );
  assert.equal(guestWelcome.you, seated.actors.find((actor) => actor.name === "Ola").id);

  guest.ws.close();
  const away = await until(
    host,
    (message) =>
      message.type === "state" && message.actors.some((actor) => actor.away),
  );
  assert.equal(away.actors.length, 2);

  const returned = await connect(server.port);
  clients.push(returned);
  returned.send({
    type: "join",
    code: welcome.code,
    nick: "Ktoś inny",
    token: guestWelcome.token,
  });
  const returnedWelcome = await until(returned, (message) => message.type === "welcome");
  assert.equal(returnedWelcome.you, guestWelcome.you);
  const back = await until(
    host,
    (message) =>
      message.type === "state" &&
      message.actors.length === 2 &&
      message.actors.every((actor) => !actor.away),
  );
  assert.equal(back.actors.find((actor) => actor.id === guestWelcome.you).name, "Ola");

  host.send({ type: "kick", id: guestWelcome.you });
  const kicked = await until(returned, (message) => message.type === "error");
  assert.match(kicked.message, /usunął/);
  const alone = await until(
    host,
    (message) => message.type === "state" && message.actors.length === 1,
  );
  assert.equal(alone.actors[0].id, welcome.you);

  const denied = await connect(server.port);
  clients.push(denied);
  denied.send({
    type: "join",
    code: welcome.code,
    nick: "Ola",
    token: guestWelcome.token,
  });
  const expired = await until(denied, (message) => message.type === "error");
  assert.match(expired.message, /wygasło/);

  const solo = await connect(server.port);
  clients.push(solo);
  solo.send({ type: "create", nick: "Ty", fillBots: true });
  const soloWelcome = await until(solo, (message) => message.type === "welcome");
  await until(solo, (message) => message.type === "state" && message.status === "playing");
  const taker = await connect(server.port);
  clients.push(taker);
  taker.send({ type: "join", code: soloWelcome.code, nick: "Inny" });
  const taken = await until(taker, (message) => message.type === "welcome");
  assert.equal(taken.you, soloWelcome.you);

  console.log("rejoin ok");
} finally {
  for (const client of clients) {
    try {
      client.ws.close();
    } catch {
      // Już zamknięte.
    }
  }
  await server.close();
}
