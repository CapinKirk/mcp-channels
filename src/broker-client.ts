// Shared broker-connection helpers used by both tail.ts and chat.ts. Wraps
// the unix-socket dial, auto-spawns the broker if no socket is listening, and
// provides a small request/response abstraction over newline-delimited JSON.

import { Socket } from "node:net";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BROKER_DIR, BROKER_SOCK, type BrokerMsg, type ClientMsgInit } from "./shared.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

function connect(): Promise<Socket> {
  return new Promise((resolveP, rejectP) => {
    const sock = new Socket();
    const onErr = (err: Error) => {
      sock.removeAllListeners();
      rejectP(err);
    };
    sock.once("error", onErr);
    sock.connect(BROKER_SOCK, () => {
      sock.removeListener("error", onErr);
      resolveP(sock);
    });
  });
}

async function spawnBroker(): Promise<void> {
  mkdirSync(BROKER_DIR, { recursive: true });
  const brokerJs = resolve(__dirname, "broker.js");
  const target = existsSync(brokerJs) ? brokerJs : resolve(__dirname, "broker.ts");
  const cmd = target.endsWith(".ts") ? "tsx" : process.execPath;
  const child = spawn(cmd, [target], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  child.unref();
  const start = Date.now();
  while (Date.now() - start < 3000) {
    if (existsSync(BROKER_SOCK)) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error("broker did not start within 3s");
}

export async function ensureConnected(): Promise<Socket> {
  try {
    return await connect();
  } catch {
    await spawnBroker();
    return await connect();
  }
}

export interface BrokerClient {
  call<T = unknown>(body: ClientMsgInit): Promise<T>;
  onPush(handler: (msg: BrokerMsg) => void): void;
  socket: Socket;
}

/**
 * Wrap a connected socket in a request/response client. The handler installed
 * via onPush is called with every broker message that is NOT a response to a
 * pending request (i.e., every `event` and `whisper` frame). Response frames
 * (`ok`, `error`) resolve or reject the corresponding outstanding promise.
 */
export function makeClient(sock: Socket): BrokerClient {
  let buf = "";
  let nextId = 1;
  const pending = new Map<number, { resolve: (d: unknown) => void; reject: (e: Error) => void }>();
  let pushHandler: ((msg: BrokerMsg) => void) | null = null;

  sock.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg: BrokerMsg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (
        msg.type === "event" ||
        msg.type === "whisper" ||
        msg.type === "roster_update" ||
        msg.type === "subchannel_event" ||
        msg.type === "subchannel_membership"
      ) {
        pushHandler?.(msg);
        continue;
      }
      const p = pending.get(msg.reqId);
      if (!p) continue;
      pending.delete(msg.reqId);
      if (msg.type === "ok") p.resolve(msg.data);
      else p.reject(new Error(msg.message));
    }
  });

  return {
    call<T = unknown>(body: ClientMsgInit): Promise<T> {
      const reqId = nextId++;
      return new Promise<T>((resolveP, rejectP) => {
        pending.set(reqId, {
          resolve: (d) => resolveP(d as T),
          reject: rejectP,
        });
        sock.write(JSON.stringify({ ...body, reqId }) + "\n");
      });
    },
    onPush(handler) {
      pushHandler = handler;
    },
    socket: sock,
  };
}
