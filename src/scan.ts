/**
 * Массовый опрос пачки адресов: перемешивание, пул `UdpPool`, предохранитель при падении сети (`checkBlackout`) и переспрос молчунов через запасной выход.
 */

import { DIRECT_EXIT, type Exit } from "./exits";
import { queryServer, type A2sReply, type QueryOptions } from "./query";
import { UdpPool } from "./transport";

export type BlackoutOptions = {
  answered: number;
  asked: number;
  aliveBefore: number;
  stillAlive: number;
  // Минимум живых, чтобы вообще судить о доле падения (иначе 1 выключенный сервер дал бы 0 %)
  minAlive?: number;
  ratioMin?: number;
};

export type ScanBatchOptions = QueryOptions & {
  sockets?: number;
  recheckLimit?: number;
  // Если задан — при падении сети вернёт `refused` и не пойдёт на запасной выход
  blackout?: {
    aliveAddrs: Set<string>;
    minAlive?: number;
    ratioMin?: number;
  };
  onError?: (addr: string, error: unknown) => void;
};

export type ScanBatchResult = {
  answers: Map<string, A2sReply>;
  asked: number;
  answered: number;
  rechecked: number;
  refused: string;
};

// Возвращает текст причины, если опросу нельзя верить, или пустую строку
export function checkBlackout(opts: BlackoutOptions): string {
  const minAlive = opts.minAlive ?? 10;
  const ratioMin = opts.ratioMin ?? 2 / 3;

  if (opts.asked > 0 && opts.answered === 0) {
    return "не ответил ни один сервер: нет сети";
  }
  if (opts.aliveBefore >= minAlive && opts.stillAlive < opts.aliveBefore * ratioMin) {
    return `опрос не засчитан: из ${opts.aliveBefore} живых ответили ${opts.stillAlive}, похоже, режут нас`;
  }
  return "";
}

export async function scanBatch(
  addrs: string[],
  exits: Exit[] = [DIRECT_EXIT],
  opts: ScanBatchOptions = {},
): Promise<ScanBatchResult> {
  const unique = [...new Set(addrs)];
  if (!unique.length) {
    return { answers: new Map(), asked: 0, answered: 0, rechecked: 0, refused: "" };
  }

  const [primary = DIRECT_EXIT, ...spares] = exits;
  const answers = await queryMany(unique, primary, opts);
  const answered = answers.size;

  if (opts.blackout) {
    let stillAlive = 0;
    for (const addr of opts.blackout.aliveAddrs) {
      if (answers.has(addr)) stillAlive++;
    }
    const refused = checkBlackout({
      asked: unique.length,
      answered,
      aliveBefore: opts.blackout.aliveAddrs.size,
      stillAlive,
      minAlive: opts.blackout.minAlive,
      ratioMin: opts.blackout.ratioMin,
    });
    if (refused) {
      return { answers, asked: unique.length, answered, rechecked: 0, refused };
    }
  }

  let rechecked = 0;
  const spare = spares.length ? spares[Math.floor(Math.random() * spares.length)] : undefined;
  if (spare) {
    const limit = opts.recheckLimit ?? 500;
    const silent = shuffle(unique.filter((addr) => !answers.has(addr))).slice(0, limit);
    if (silent.length) {
      try {
        const extra = await queryMany(silent, spare, opts);
        for (const [addr, reply] of extra) {
          answers.set(addr, reply);
          rechecked++;
        }
      } catch (e) {
        opts.onError?.(spare.name, e);
      }
    }
  }

  return { answers, asked: unique.length, answered, rechecked, refused: "" };
}

export async function queryMany(
  addrs: string[],
  exit: Exit,
  opts: ScanBatchOptions = {},
): Promise<Map<string, A2sReply>> {
  const pool = await UdpPool.open({ exit, sockets: opts.sockets });
  const answers = new Map<string, A2sReply>();

  try {
    await Promise.all(
      shuffle(addrs).map(async (addr) => {
        const session = pool.session(addr);
        try {
          const reply = await queryServer(session, opts);
          if (!("error" in reply)) answers.set(addr, reply);
        } catch (e) {
          opts.onError?.(addr, e);
        } finally {
          session.close();
        }
      }),
    );
  } finally {
    pool.close();
  }

  return answers;
}

export function shuffle<Item>(items: Item[]): Item[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}
