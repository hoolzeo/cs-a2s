/**
 * Пул UDP-сокетов с общим темпом рассылки и приоритетом уже ответивших серверов.
 * Ключ сессии — `ip:port`: ответ HLTV с соседнего порта того же IP отбрасывается.
 */

import { DIRECT_EXIT, openWire, type Exit, type Wire } from "./exits";

const SOCKETS = 8;
const PUMP_MS = 2;
const BURST = 50;

export type A2sSession = {
  send(payload: Uint8Array): Promise<boolean>;
  next(deadline: number): Promise<Uint8Array | null>;
};

type Waiter = {
  resolve: (datagram: Uint8Array | null) => void;
  timer: ReturnType<typeof setTimeout>;
};

type Slot = { queue: Uint8Array[]; waiter: Waiter | null; has_answered: boolean };

type Job = {
  wire: Wire;
  payload: Uint8Array;
  ip: string;
  port: number;
  resolve: (isSent: boolean) => void;
};

export class UdpPool {
  private wires: Wire[] = [];
  private slots = new Map<string, Slot>();
  private cursor = 0;

  private started: Job[] = [];
  private fresh: Job[] = [];

  private allowance = BURST;
  private pumpedAt = performance.now();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  private constructor(private readonly rate: number) {}

  static async open(opts: { exit?: Exit; sockets?: number } = {}): Promise<UdpPool> {
    const exit = opts.exit ?? DIRECT_EXIT;
    const sockets = opts.sockets ?? SOCKETS;
    const pool = new UdpPool(exit.rate);
    const count = exit.kind === "direct" ? sockets : 1;
    pool.wires = await Promise.all(
      Array.from({ length: count }, () =>
        openWire(exit, (address, datagram) => pool.deliver(address, datagram)),
      ),
    );
    return pool;
  }

  session(address: string): A2sSession & { close(): void } {
    const [ip = "", port = ""] = address.split(":");
    const slot: Slot = { queue: [], waiter: null, has_answered: false };
    this.slots.set(address, slot);

    const wire = this.wires[this.cursor++ % this.wires.length]!;

    return {
      send: (payload) => {
        if (this.closed) return Promise.resolve(false);
        return new Promise((resolve) => {
          const queue = slot.has_answered ? this.started : this.fresh;
          queue.push({ wire, payload, ip, port: Number(port), resolve });
          this.schedule();
        });
      },
      next: (deadline) => nextDatagram(slot, deadline),
      close: () => {
        if (slot.waiter) {
          clearTimeout(slot.waiter.timer);
          slot.waiter.resolve(null);
        }
        if (this.slots.get(address) === slot) this.slots.delete(address);
      },
    };
  }

  close() {
    this.closed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    for (const job of [...this.started, ...this.fresh]) job.resolve(false);
    for (const wire of this.wires) wire.close();
    this.started = [];
    this.fresh = [];
    this.wires = [];
  }

  private deliver(address: string, datagram: Uint8Array) {
    const slot = this.slots.get(address);
    if (!slot) return;
    slot.has_answered = true;

    const { waiter } = slot;
    if (!waiter) {
      slot.queue.push(datagram);
      return;
    }

    slot.waiter = null;
    clearTimeout(waiter.timer);
    waiter.resolve(datagram);
  }

  private schedule() {
    this.timer ??= setTimeout(() => this.pump(), PUMP_MS);
  }

  private pump() {
    this.timer = null;

    const now = performance.now();
    const earned = ((now - this.pumpedAt) * this.rate) / 1000;
    this.allowance = Math.min(BURST, this.allowance + earned);
    this.pumpedAt = now;

    while (this.allowance >= 1) {
      const queue = this.started.length ? this.started : this.fresh;
      const job = queue[0];
      if (!job) return;

      const result = job.wire.send(job.payload, job.ip, job.port);
      if (result === "busy") break;

      queue.shift();
      this.allowance--;
      job.resolve(result === "sent");
    }

    if (this.started.length || this.fresh.length) this.schedule();
  }
}

function nextDatagram(slot: Slot, deadline: number): Promise<Uint8Array | null> {
  const queued = slot.queue.shift();
  if (queued) return Promise.resolve(queued);

  return new Promise((resolve) => {
    const timer = setTimeout(
      () => {
        slot.waiter = null;
        resolve(null);
      },
      Math.max(0, deadline - Date.now()),
    );
    slot.waiter = { resolve, timer };
  });
}
