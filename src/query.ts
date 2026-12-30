/**
 * Высокоуровневый опрос одного адреса поверх `A2sSession`: `queryInfo`, `queryPlayers`, `queryRules`, `queryServer`.
 * При каждом валидном челлендже `0x41` дедлайн сдвигается на полный таймаут (не сгорает в очереди хоста).
 */

import {
  buildInfoRequest,
  buildPlayersRequest,
  buildRulesRequest,
  isWholeReply,
  isLikelyReunionTruncated,
  parseChallenge,
  parseInfo,
  parsePlayers,
  parseRefusal,
  parseRules,
  SplitBuffer,
  type A2sInfo,
  type A2sPlayer,
  type A2sRule,
  type Engine,
} from "./packets";
import type { A2sSession } from "./transport";

const INFO_TIMEOUT_MS = 1000;
const LIST_TIMEOUT_MS = 1000;
const INFO_ATTEMPTS = 2;
const DEFAULT_LIST_ATTEMPTS = 2;
const SECOND_FORM_WAIT_MS = 150;
const MAX_CHALLENGES = 2;

export type InfoReply = { info: A2sInfo; ping: number };
export type A2sFailure = { error: "silent" | "send" } | { error: "refused"; text: string };

export type A2sReply = {
  info: A2sInfo;
  ping: number;
  players: A2sPlayer[] | null;
  players_complete: boolean;
  listed_at: number;
  rules: A2sRule[] | null;
  rules_complete: boolean;
  is_compressed: boolean;
};

export type QueryOptions = {
  players?: boolean;
  rules?: boolean;
  listAttempts?: number;
  infoTimeoutMs?: number;
  listTimeoutMs?: number;
};

export async function queryServer(
  session: A2sSession,
  opts: QueryOptions = {},
): Promise<A2sReply | A2sFailure> {
  const answer = await queryInfo(session, opts.infoTimeoutMs ?? INFO_TIMEOUT_MS);
  if ("error" in answer) return answer;

  const { info, ping } = answer;
  const split = new SplitBuffer(info.engine);
  const attempts = opts.listAttempts ?? DEFAULT_LIST_ATTEMPTS;
  const listTimeout = opts.listTimeoutMs ?? LIST_TIMEOUT_MS;

  let players: A2sPlayer[] | null = null;
  let players_complete = false;
  if (opts.players !== false) {
    let res: { players: A2sPlayer[]; is_complete: boolean } | null = null;
    let emptyFallback: { players: A2sPlayer[]; is_complete: boolean } | null = null;
    for (let i = 0; i < attempts && !res; i++) {
      if (i > 0 && info.players === 0) break;
      const got = await askList(session, split, buildPlayersRequest, parsePlayers, listTimeout);
      if (!got) continue;
      // ReUnion `query_bugfix` вставляет пустой `0x44` между двумя `INFO` при паузе сервера: при `info.players > 0` пробуем переспросить
      if (got.players.length === 0 && info.players > 0 && i + 1 < attempts) {
        emptyFallback ??= got;
        continue;
      }
      res = got;
    }
    const finalPlayers = res ?? emptyFallback;
    players = finalPlayers ? finalPlayers.players : null;
    players_complete = Boolean(finalPlayers?.is_complete);
  }
  const listed_at = Date.now();

  let rules: A2sRule[] | null = null;
  let rules_complete = false;
  if (opts.rules) {
    for (let i = 0; i < attempts && !rules; i++) {
      const res = await askList(session, split, buildRulesRequest, parseRulesWithStatus, listTimeout);
      if (res) {
        rules = res.rules;
        rules_complete = res.is_complete;
      }
    }
  }

  return {
    info,
    ping,
    players,
    players_complete,
    listed_at,
    rules,
    rules_complete,
    is_compressed: split.is_compressed,
  };
}

function parseRulesWithStatus(datagram: Uint8Array): { rules: A2sRule[]; is_complete: boolean } | null {
  if (datagram.length < 7 || !isWholeReply(datagram) || datagram[4] !== 0x45) return null;
  const parsed = parseRules(datagram);
  if (!parsed) return null;
  const view = new DataView(datagram.buffer, datagram.byteOffset, datagram.byteLength);
  const declared = view.getUint16(5, true);
  const last = parsed.at(-1)?.name ?? "";
  return {
    rules: parsed,
    is_complete: parsed.length >= declared && !isLikelyReunionTruncated(datagram.length, last),
  };
}

export async function queryInfo(
  session: A2sSession,
  timeoutMs = INFO_TIMEOUT_MS,
): Promise<InfoReply | A2sFailure> {
  let answer = await askInfo(session, timeoutMs);
  for (let attempt = 1; attempt < INFO_ATTEMPTS && answer === null; attempt++) {
    answer = await askInfo(session, timeoutMs);
  }

  if (answer === null) return { error: "silent" };
  if (answer === "send-failed") return { error: "send" };
  if ("refused" in answer) return { error: "refused", text: answer.refused };
  return answer;
}

export async function queryPlayers(
  session: A2sSession,
  engine: Engine = "goldsrc",
  attempts = DEFAULT_LIST_ATTEMPTS,
  timeoutMs = LIST_TIMEOUT_MS,
): Promise<{ players: A2sPlayer[]; is_complete: boolean } | null> {
  const split = new SplitBuffer(engine);
  let res: { players: A2sPlayer[]; is_complete: boolean } | null = null;
  for (let i = 0; i < attempts && !res; i++) {
    res = await askList(session, split, buildPlayersRequest, parsePlayers, timeoutMs);
  }
  return res;
}

export async function queryRules(
  session: A2sSession,
  engine: Engine = "goldsrc",
  attempts = DEFAULT_LIST_ATTEMPTS,
  timeoutMs = LIST_TIMEOUT_MS,
): Promise<A2sRule[] | null> {
  const split = new SplitBuffer(engine);
  let res: A2sRule[] | null = null;
  for (let i = 0; i < attempts && !res; i++) {
    res = await askList(session, split, buildRulesRequest, parseRules, timeoutMs);
  }
  return res;
}

// Приватное

type InfoAnswer = InfoReply | { refused: string } | "send-failed" | null;

async function askInfo(session: A2sSession, timeoutMs: number): Promise<InfoAnswer> {
  if (!(await session.send(buildInfoRequest()))) return "send-failed";

  let sentAt = Date.now();
  let deadline = sentAt + timeoutMs;
  const split = new SplitBuffer("goldsrc");
  let challenges = 0;
  let modern: A2sInfo | null = null;
  let legacy: A2sInfo | null = null;
  let ping = 0;

  for (;;) {
    const reply = await receive(session, deadline, split);
    if (!reply) break;

    const challenge = parseChallenge(reply);
    if (challenge) {
      if (challenges >= MAX_CHALLENGES) continue;
      challenges++;
      if (!(await session.send(buildInfoRequest(challenge)))) return "send-failed";
      sentAt = Date.now();
      deadline = sentAt + timeoutMs;
      continue;
    }

    const refused = parseRefusal(reply);
    if (refused !== null) return { refused };

    const info = parseInfo(reply);
    if (!info) continue;

    if (!modern && !legacy) ping = Date.now() - sentAt;

    if (info.is_legacy) legacy = info;
    else modern = info;
    if (modern && legacy) break;
    if (info.engine === "source") break;

    deadline = Math.min(deadline, Date.now() + SECOND_FORM_WAIT_MS);
  }

  if (modern && legacy) {
    return { info: { ...modern, reported_address: legacy.reported_address }, ping };
  }

  const info = modern ?? legacy;
  return info ? { info, ping } : null;
}

async function askList<Answer>(
  session: A2sSession,
  split: SplitBuffer,
  buildRequest: (challenge?: Uint8Array) => Uint8Array,
  parse: (datagram: Uint8Array) => Answer | null,
  timeoutMs: number,
): Promise<Answer | null> {
  if (!(await session.send(buildRequest()))) return null;

  let deadline = Date.now() + timeoutMs;
  let challenges = 0;

  for (;;) {
    const reply = await receive(session, deadline, split);
    if (!reply) return null;

    const challenge = parseChallenge(reply);
    if (challenge) {
      if (challenges >= MAX_CHALLENGES) continue;
      challenges++;
      if (!(await session.send(buildRequest(challenge)))) return null;
      deadline = Date.now() + timeoutMs;
      continue;
    }

    const parsed = parse(reply);
    if (parsed !== null) return parsed;
  }
}

async function receive(
  session: A2sSession,
  deadline: number,
  split: SplitBuffer,
): Promise<Uint8Array | null> {
  for (;;) {
    if (deadline - Date.now() < 1) return null;
    const datagram = await session.next(deadline);
    if (!datagram) return null;
    if (isWholeReply(datagram)) return datagram;
    const assembled = split.push(datagram);
    if (assembled) return assembled;
  }
}
