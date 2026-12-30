/**
 * Признаки накрутки по одному ответу A2S: невозможный счётчик и нарисованный список игроков.
 * Если список `rules` уже запрошен в `reply`, лишний запрос `A2S_RULES` не делается.
 */

import {
  buildRulesRequest,
  isWholeReply,
  MAX_SLOTS,
  parseChallenge,
  parseRuleNamesWithStatus,
  SplitBuffer,
  type A2sInfo,
  type A2sPlayer,
  type Engine,
} from "./packets";
import type { A2sReply } from "./query";
import type { A2sSession } from "./transport";

const UNDECLARED_MIN = 4;
const FRACTION_SPREAD = 0.01;
const CHANCE_MAX = 1e-9;
const RULES_TIMEOUT_MS = 1000;
const MAX_CHALLENGES = 2;

const REAL_CVARS = [
  "sv_accelerate",
  "sv_airaccelerate",
  "sv_friction",
  "sv_stepsize",
  "sv_stopspeed",
  "edgefriction",
  "pausable",
  "deathmatch",
  "metamod_version",
  "amxmodx_version",
];

export type FakeSign = "impossible_count" | "drawn_list";

export type FakeCheck = {
  fake_signs: FakeSign[];
  has_all_signs: boolean;
};

type SharedClock = "own" | "doubtful" | "drawn";

export async function detectFakeSigns(session: A2sSession, reply: A2sReply): Promise<FakeCheck> {
  const { info, players, players_complete } = reply;
  const clock = players_complete && players ? readSharedClock(info, players) : "own";

  let isClockDrawn: boolean | null = clock === "drawn";
  if (clock === "doubtful") {
    if (reply.rules) {
      const hasReal = reply.rules.some((rule) => REAL_CVARS.includes(rule.name));
      isClockDrawn = hasReal
        ? false
        : reply.rules_complete && reply.rules.length > 0
          ? true
          : null;
    } else {
      const got = await askRuleNames(session, info.engine);
      if (!got) {
        isClockDrawn = null;
      } else if (REAL_CVARS.some((cvar) => got.names.has(cvar))) {
        // Даже если ответ обрезан, наличие хотя бы одного настоящего cvar доказывает честный сервер
        isClockDrawn = false;
      } else {
        isClockDrawn = got.is_complete ? true : null;
      }
    }
  }

  const fake_signs: FakeSign[] = [];
  if (isImpossibleCount(info)) fake_signs.push("impossible_count");
  if (players_complete && players && (isClockDrawn === true || hasScoredNewcomers(players))) {
    fake_signs.push("drawn_list");
  }

  return { fake_signs, has_all_signs: players_complete && isClockDrawn !== null };
}

async function askRuleNames(
  session: A2sSession,
  engine: Engine,
): Promise<{ names: Set<string>; is_complete: boolean } | null> {
  if (!(await session.send(buildRulesRequest()))) return null;
  const split = new SplitBuffer(engine);
  let deadline = Date.now() + RULES_TIMEOUT_MS;
  let challenges = 0;

  for (;;) {
    if (deadline - Date.now() < 1) return null;
    const datagram = await session.next(deadline);
    if (!datagram) return null;
    const reply = isWholeReply(datagram) ? datagram : split.push(datagram);
    if (!reply) continue;

    const challenge = parseChallenge(reply);
    if (challenge) {
      if (challenges >= MAX_CHALLENGES) continue;
      challenges++;
      if (!(await session.send(buildRulesRequest(challenge)))) return null;
      deadline = Date.now() + RULES_TIMEOUT_MS;
      continue;
    }

    if (reply[4] === 0x45) return parseRuleNamesWithStatus(reply);
  }
}

function isImpossibleCount(info: A2sInfo): boolean {
  if (info.players > MAX_SLOTS[info.engine]) return true;
  return info.bots !== null && info.bots > info.players;
}

function hasScoredNewcomers(players: A2sPlayer[]): boolean {
  return players.filter((player) => player.seconds < 1 && player.frags !== 0).length >= UNDECLARED_MIN;
}

function readSharedClock(info: A2sInfo, players: A2sPlayer[]): SharedClock {
  if (info.engine !== "goldsrc") return "own";

  const seconds = players.map((player) => player.seconds).filter((value) => value > 1);
  const times = [...new Set(seconds)];
  const undeclared = times.length - (info.bots ?? 0);
  if (undeclared < UNDECLARED_MIN) return "own";

  const first = times[0]!;
  const shifts = times.map((value) => value - first - Math.round(value - first));
  const spread = Math.max(...shifts) - Math.min(...shifts);
  if (spread >= FRACTION_SPREAD) return "own";

  return isCoincidence(times, undeclared) ? "doubtful" : "drawn";
}

function isCoincidence(times: number[], players: number): boolean {
  let step = 1;
  while (step > FRACTION_SPREAD && times.some((value) => value % step !== 0)) step /= 2;
  const same = Math.max(step, FRACTION_SPREAD);
  return players * same ** (players - 1) > CHANCE_MAX;
}
