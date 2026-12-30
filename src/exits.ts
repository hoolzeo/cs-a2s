/**
 * Откуда уходят датаграммы опроса: прямой сокет или SOCKS5-прокси (`UDP ASSOCIATE`).
 * Адрес прокси и пароль в лог и в текст ошибки не попадают: выход называется `direct` или `proxy1`.
 */

import { lookup } from "node:dns/promises";

const DIRECT_RATE = 5000;
const PROXY_RATE = 1000;
const HANDSHAKE_TIMEOUT_MS = 5000;
const HEADER_BYTES = 10;
const IPV4 = 1;

export type Exit = { name: string; rate: number } & (
  | { kind: "direct" }
  | { kind: "socks5"; host: string; port: number; user: string; password: string }
);

export const DIRECT_EXIT: Exit = { kind: "direct", name: "direct", rate: DIRECT_RATE };

type SendResult = "sent" | "busy" | "lost";

export type Wire = {
  send(payload: Uint8Array, ip: string, port: number): SendResult;
  close(): void;
};

type OnDatagram = (address: string, datagram: Uint8Array) => void;

export function parseExits(items: string[]): Exit[] {
  const exits = items
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item, index) => {
      const exit = parseExit(item, `proxy${index}`);
      if (!exit) throw new Error(`A2S_EXITS: выход номер ${index + 1} не разобран`);
      return exit;
    });

  return exits.length ? exits : [DIRECT_EXIT];
}

export function openWire(exit: Exit, onDatagram: OnDatagram): Promise<Wire> {
  return exit.kind === "direct" ? openDirect(onDatagram) : openProxy(exit, onDatagram);
}

type ProxyExit = Extract<Exit, { kind: "socks5" }>;

function parseExit(item: string, name: string): Exit | null {
  const [address, query = ""] = item.split("?");
  const rawRate = Number(new URLSearchParams(query).get("rate") ?? NaN);
  const rate = Number.isFinite(rawRate) && rawRate > 0 ? rawRate : null;

  if (address === "direct") return { ...DIRECT_EXIT, rate: rate ?? DIRECT_RATE };

  const url = URL.canParse(address!) ? new URL(address!) : null;
  if (url?.protocol !== "socks5:" || !url.hostname || !url.port) return null;

  return {
    kind: "socks5",
    name,
    rate: rate ?? PROXY_RATE,
    host: url.hostname,
    port: Number(url.port),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
  };
}

async function openDirect(onDatagram: OnDatagram): Promise<Wire> {
  const socket = await openSocket((datagram, ip, port) => onDatagram(`${ip}:${port}`, datagram));
  return {
    send: (payload, ip, port) => trySend(socket, payload, ip, port),
    close: () => socket.close(),
  };
}

function openSocket(onData: (datagram: Uint8Array, ip: string, port: number) => void) {
  return Bun.udpSocket({
    socket: {
      data: (_socket, buffer, port, ip) => onData(new Uint8Array(buffer), ip, port),
      // ECONNREFUSED с закрытого порта: для опроса это молчание, без обработчика процесс падает
      error: () => {},
    },
  });
}

function trySend(
  socket: Bun.udp.Socket<"buffer">,
  payload: Uint8Array,
  ip: string,
  port: number,
): SendResult {
  try {
    return socket.send(payload, port, ip) ? "sent" : "busy";
  } catch {
    return "lost";
  }
}

type Relay = { ip: string; port: number; close(): void };

async function openProxy(exit: ProxyExit, onDatagram: OnDatagram): Promise<Wire> {
  let relay: Relay | null = null;
  let isDead = false;
  let isClosed = false;
  let retries = 1;

  const socket = await openSocket((datagram, ip, port) => {
    if (ip !== relay?.ip || port !== relay.port) return;
    const unwrapped = unwrap(datagram);
    if (unwrapped) onDatagram(unwrapped.address, unwrapped.payload);
  });

  const reconnect = () => {
    relay = null;
    if (isClosed || isDead) return;
    if (retries-- <= 0) {
      isDead = true;
      return;
    }

    associate(exit, reconnect).then(
      (next) => {
        if (isClosed) next.close();
        else relay = next;
      },
      () => {
        isDead = true;
      },
    );
  };

  try {
    relay = await associate(exit, reconnect);
  } catch (e) {
    socket.close();
    throw e;
  }

  return {
    send: (payload, ip, port) => {
      if (isDead) return "lost";
      if (!relay) return "busy";
      return trySend(socket, wrap(payload, ip, port), relay.ip, relay.port);
    },
    close: () => {
      isClosed = true;
      relay?.close();
      socket.close();
    },
  };
}

async function associate(exit: ProxyExit, onLost: () => void): Promise<Relay> {
  let inbox = Buffer.alloc(0);
  let wake: (() => void) | null = null;
  let isLost = false;
  let isReady = false;

  const lose = () => {
    if (isLost) return;
    isLost = true;
    wake?.();
    if (isReady) onLost();
  };

  const expiry = Promise.withResolvers<never>();
  let isExpired = false;
  const timer = setTimeout(() => {
    isExpired = true;
    lose();
    expiry.reject(new Error("срок вышел"));
  }, HANDSHAKE_TIMEOUT_MS);

  const connect = async () => {
    const { address } = await lookup(exit.host, { family: 4 });
    const socket = await Bun.connect({
      hostname: address,
      port: exit.port,
      socket: {
        data: (_socket, chunk) => {
          inbox = Buffer.concat([inbox, chunk]);
          wake?.();
        },
        close: lose,
        error: lose,
      },
    });
    if (isExpired) socket.end();
    return { tcp: socket, proxyIp: address };
  };

  const { tcp, proxyIp } = await Promise.race([connect(), expiry.promise]).catch(() => {
    clearTimeout(timer);
    throw new Error(`${exit.name}: прокси недоступен`);
  });

  const read = async (bytes: number) => {
    while (inbox.length < bytes) {
      if (isLost) throw new Error(`${exit.name}: прокси закрыл соединение`);
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
    const head = inbox.subarray(0, bytes);
    inbox = inbox.subarray(bytes);
    return head;
  };

  try {
    tcp.write(Buffer.from([5, 1, exit.user ? 2 : 0]));
    const [, method] = await read(2);

    if (method === 2) {
      const user = Buffer.from(exit.user);
      const password = Buffer.from(exit.password);
      tcp.write(
        Buffer.concat([
          Buffer.from([1, user.length]),
          user,
          Buffer.from([password.length]),
          password,
        ]),
      );
      const [, refused] = await read(2);
      if (refused) throw new Error(`${exit.name}: прокси не принял логин`);
    } else if (method !== 0) {
      throw new Error(`${exit.name}: прокси не принял способ входа`);
    }

    tcp.write(Buffer.from([5, 3, 0, IPV4, 0, 0, 0, 0, 0, 0]));
    const reply = await read(HEADER_BYTES);
    if (reply[1] !== 0 || reply[3] !== IPV4) {
      throw new Error(`${exit.name}: прокси не передаёт UDP`);
    }

    isReady = true;

    const named = [...reply.subarray(4, 8)].join(".");
    const ip = isPrivateIp(named) ? proxyIp : named;

    return { ip, port: reply.readUInt16BE(8), close: () => tcp.end() };
  } catch (e) {
    tcp.end();
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

function wrap(payload: Uint8Array, ip: string, port: number): Uint8Array {
  const datagram = Buffer.alloc(HEADER_BYTES + payload.length);
  datagram[3] = IPV4;
  datagram.set(ip.split(".").map(Number), 4);
  datagram.writeUInt16BE(port, 8);
  datagram.set(payload, HEADER_BYTES);
  return datagram;
}

function unwrap(datagram: Uint8Array): { address: string; payload: Uint8Array } | null {
  if (datagram.length <= HEADER_BYTES) return null;
  if (datagram[0] || datagram[1] || datagram[2] || datagram[3] !== IPV4) return null;
  const ip = datagram.subarray(4, 8).join(".");
  const port = datagram[8]! * 256 + datagram[9]!;
  return { address: `${ip}:${port}`, payload: datagram.subarray(HEADER_BYTES) };
}

const CANONICAL_IPV4 = /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/;

export function isPrivateIp(ip: string): boolean {
  if (!CANONICAL_IPV4.test(ip)) return true;
  const parts = ip.split(".").map(Number) as [number, number, number, number];
  if (parts.some((n) => n > 255)) return true;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100) return b >= 64 && b < 128;
  if (a === 169) return b === 254;
  if (a === 172) return b >= 16 && b < 32;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return false;
}
