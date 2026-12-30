import { describe, expect, test } from "bun:test";

import {
  checkBlackout,
  decodeName,
  detectFakeSigns,
  isPrivateIp,
  MAX_SLOTS,
  parseExits,
  parseInfo,
  parsePlayers,
  parseRules,
  queryInfo,
  queryServer,
  SplitBuffer,
  UdpPool,
  type A2sSession,
} from "./index";

function cstr(text: string, encoding: BufferEncoding = "utf8"): Buffer {
  return Buffer.concat([Buffer.from(text, encoding), Buffer.from([0])]);
}

function modernInfo(opts?: {
  protocol?: number;
  name?: string;
  map?: string;
  folder?: string;
  game?: string;
  appId?: number;
  players?: number;
  slots?: number;
  bots?: number;
  os?: string;
  password?: number;
  vac?: number;
  version?: string;
}): Buffer {
  const o = {
    protocol: 48,
    name: "Test Server",
    map: "de_dust2",
    folder: "cstrike",
    game: "Counter-Strike",
    appId: 10,
    players: 12,
    slots: 32,
    bots: 2,
    os: "l",
    password: 0,
    vac: 1,
    version: "1.1.2.7/Stdio",
    ...opts,
  };
  const appBuf = Buffer.alloc(2);
  appBuf.writeUInt16LE(o.appId, 0);
  return Buffer.concat([
    Buffer.from([0xff, 0xff, 0xff, 0xff, 0x49, o.protocol]),
    cstr(o.name),
    cstr(o.map),
    cstr(o.folder),
    cstr(o.game),
    appBuf,
    Buffer.from([o.players, o.slots, o.bots, 0x64, o.os.charCodeAt(0), o.password, o.vac]),
    cstr(o.version),
  ]);
}

function legacyInfo(addr: string, bots = 3, vac = 1): Buffer {
  return Buffer.concat([
    Buffer.from([0xff, 0xff, 0xff, 0xff, 0x6d]),
    cstr(addr),
    cstr("Legacy CS"),
    cstr("de_inferno"),
    cstr("cstrike"),
    cstr("Counter-Strike"),
    Buffer.from([10, 32, 48, 0x64, 0x77, 1, 0, vac, bots]),
  ]);
}

function playersPacket(list: { index: number; nick: string; frags: number; seconds: number }[]) {
  const parts: Buffer[] = [Buffer.from([0xff, 0xff, 0xff, 0xff, 0x44, list.length])];
  for (const p of list) {
    const tail = Buffer.alloc(8);
    tail.writeInt32LE(p.frags, 0);
    tail.writeFloatLE(p.seconds, 4);
    parts.push(Buffer.from([p.index]), cstr(p.nick), tail);
  }
  return Buffer.concat(parts);
}

function fakeSession(replies: Uint8Array[]): A2sSession & { sent: Uint8Array[] } {
  const queue = [...replies];
  const sent: Uint8Array[] = [];
  return {
    sent,
    send: async (payload) => {
      sent.push(payload);
      return true;
    },
    next: async () => queue.shift() ?? null,
  };
}

describe("packets", () => {
  test("INFO 0x49 разбирает os, vac, version и game_desc", () => {
    const info = parseInfo(modernInfo())!;
    expect(info.engine).toBe("goldsrc");
    expect(info.os).toBe("linux");
    expect(info.vac).toBe(true);
    expect(info.version).toBe("1.1.2.7/Stdio");
    expect(info.game_desc).toBe("Counter-Strike");
    expect(info.bots).toBe(2);
    expect(info.has_password).toBe(false);
  });

  test("INFO 0x6D разбирает reported_address, windows, password, vac и ботов", () => {
    const info = parseInfo(legacyInfo("1.2.3.4:27015", 4, 0))!;
    expect(info.is_legacy).toBe(true);
    expect(info.reported_address).toBe("1.2.3.4:27015");
    expect(info.os).toBe("windows");
    expect(info.has_password).toBe(true);
    expect(info.vac).toBe(false);
    expect(info.bots).toBe(4);
  });

  test("PLAYERS распознаёт бит 128 Reunion как is_bot", () => {
    const res = parsePlayers(
      playersPacket([
        { index: 0, nick: "Human", frags: 5, seconds: 120 },
        { index: 0x81, nick: "HiddenBot", frags: 3, seconds: 60 },
      ]),
    )!;
    expect(res.is_complete).toBe(true);
    expect(res.players[0]!.is_bot).toBe(false);
    expect(res.players[1]!.is_bot).toBe(true);
  });

  test("RULES сохраняет пары name/value в latin1", () => {
    const raw = Buffer.concat([
      Buffer.from([0xff, 0xff, 0xff, 0xff, 0x45, 2, 0]),
      cstr("amxmodx_version", "latin1"),
      cstr("1.9.0", "latin1"),
      cstr("sv_gravity", "latin1"),
      cstr("800", "latin1"),
    ]);
    expect(parseRules(raw)).toEqual([
      { name: "amxmodx_version", value: "1.9.0" },
      { name: "sv_gravity", value: "800" },
    ]);
  });

  test("CP1251 и обрезанный хвост UTF-8 декодируются корректно", () => {
    expect(decodeName(Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]))).toBe("Привет");
    expect(decodeName(Buffer.from([0xb2, 0xb3, 0xaf, 0xbf, 0xaa, 0xba, 0xa5, 0xb4, 0xa1, 0xa2, 0xab, 0xb9, 0xbb, 0x97]))).toBe(
      "ІіЇїЄєҐґЎў«№»—",
    );
    expect(decodeName(Buffer.from("Server \xd0\xd4", "latin1"))).toBe("Server РФ");
    expect(decodeName(Buffer.from("Server \xd4", "latin1"))).toBe("Server Ф");
    const full = Buffer.from("Игрок", "utf8");
    expect(decodeName(full.subarray(0, full.length - 1))).toBe("Игро");
    expect(MAX_SLOTS.source).toBe(128);
  });

  test("SplitBuffer режет bzip2-бомбу Source и держит лимит FRAGMENTS_MAX = 64", () => {
    const srcSplit = new SplitBuffer("source");
    const header = Buffer.alloc(12);
    header.writeInt32LE(-2, 0);
    header.writeUInt32LE(0x8000_0001, 4);
    header[8] = 2;
    header[9] = 0;
    expect(srcSplit.push(header)).toBeNull();
    expect(srcSplit.is_compressed).toBe(true);

    const gsSplit = new SplitBuffer("goldsrc");
    for (let i = 0; i < 80; i++) {
      const f = Buffer.alloc(14);
      f.writeInt32LE(-2, 0);
      f.writeUInt32LE(42, 4);
      f[8] = 0x0f; // 0 из 15 — никогда не завершится
      expect(gsSplit.push(f)).toBeNull();
    }
  });
});

describe("query & exits & blackout", () => {
  test("queryInfo склеивает 0x49 и reported_address из 0x6D", async () => {
    const session = fakeSession([modernInfo(), legacyInfo("5.6.7.8:27015")]);
    const res = await queryInfo(session);
    expect("error" in res).toBe(false);
    if (!("error" in res)) {
      expect(res.info.reported_address).toBe("5.6.7.8:27015");
      expect(res.info.bots).toBe(2);
    }
  });

  test("queryServer запрашивает игроков и rules по опциям", async () => {
    const challenge = Buffer.from([0xff, 0xff, 0xff, 0xff, 0x41, 1, 2, 3, 4]);
    const rules = Buffer.concat([
      Buffer.from([0xff, 0xff, 0xff, 0xff, 0x45, 1, 0]),
      cstr("mp_timelimit"),
      cstr("25"),
    ]);
    const session = fakeSession([
      modernInfo(),
      legacyInfo("1.2.3.4:27015"),
      challenge,
      playersPacket([{ index: 0x80, nick: "Bot", frags: 0, seconds: 10 }]),
      rules,
    ]);
    const res = await queryServer(session, { rules: true });
    expect("error" in res).toBe(false);
    if (!("error" in res)) {
      expect(res.players?.[0]?.is_bot).toBe(true);
      expect(res.rules).toEqual([{ name: "mp_timelimit", value: "25" }]);
    }
  });

  test("queryInfo переживает челлендж 0x41 и сдвигает дедлайн", async () => {
    const challenge = Buffer.from([0xff, 0xff, 0xff, 0xff, 0x41, 9, 8, 7, 6]);
    let step = 0;
    const session: A2sSession = {
      send: async () => true,
      next: async () => {
        step++;
        await Bun.sleep(60);
        if (step === 1) return challenge;
        if (step === 2) return modernInfo();
        return null;
      },
    };
    const res = await queryInfo(session, 90);
    expect("error" in res).toBe(false);
  });

  test("parseExits, isPrivateIp и checkBlackout", async () => {
    const exits = parseExits([
      "direct?rate=-5",
      "socks5://u:p@1.2.3.4:1080?rate=300",
    ]);
    expect(exits[0]).toMatchObject({ kind: "direct", rate: 5000 });
    expect(exits[1]).toMatchObject({ kind: "socks5", host: "1.2.3.4", port: 1080, rate: 300 });
    for (const bad of ["127.0.0.1", "100.64.0.1", "::1", "::ffff:127.0.0.1", "localhost", "2130706433", "198.18.0.1"]) {
      expect(isPrivateIp(bad), bad).toBe(true);
    }
    expect(isPrivateIp("8.8.8.8")).toBe(false);

    // send после pool.close() не висит и возвращает false
    const pool = await UdpPool.open({ sockets: 1 });
    const s1 = pool.session("127.0.0.1:27015");
    const s2 = pool.session("127.0.0.1:27015");
    s1.close();
    pool.close();
    expect(await s2.send(new Uint8Array([1, 2, 3, 4]))).toBe(false);
    s2.close();

    expect(checkBlackout({ asked: 10, answered: 0, aliveBefore: 5, stillAlive: 0 })).not.toBe("");
    expect(checkBlackout({ asked: 100, answered: 50, aliveBefore: 90, stillAlive: 50 })).not.toBe("");
    expect(checkBlackout({ asked: 100, answered: 85, aliveBefore: 90, stillAlive: 85 })).toBe("");
  });

  test("detectFakeSigns: impossible_count, drawn_list и обрезанный RULES", async () => {
    const emptySession = fakeSession([]);
    const tooMany = await queryServer(
      fakeSession([modernInfo({ players: 40, bots: 0 }), playersPacket([])]),
    );
    expect("error" in tooMany).toBe(false);
    if (!("error" in tooMany)) {
      const check = await detectFakeSigns(emptySession, tooMany);
      expect(check.fake_signs).toContain("impossible_count");
    }

    // Сомнительные целые времена (6 игроков, нет реальных cvar в RULES) -> drawn_list
    const doubtfulPlayers = playersPacket(
      [10, 20, 30, 40, 50, 60].map((seconds, i) => ({ index: i, nick: `P${i}`, frags: 1, seconds })),
    );
    const fakeRules = Buffer.concat([
      Buffer.from([0xff, 0xff, 0xff, 0xff, 0x45, 1, 0]),
      cstr("custom_only"),
      cstr("1"),
    ]);
    const drawnSession = fakeSession([
      modernInfo({ players: 6, bots: 0 }),
      legacyInfo("1.2.3.4:27015"),
      doubtfulPlayers,
      fakeRules,
    ]);
    const drawnReply = await queryServer(drawnSession);
    expect("error" in drawnReply).toBe(false);
    if (!("error" in drawnReply)) {
      expect(drawnReply.players_complete).toBe(true);
      const check = await detectFakeSigns(drawnSession, drawnReply);
      expect(check.fake_signs).toContain("drawn_list");
      expect(check.has_all_signs).toBe(true);
    }

    // Обрезанный RULES -> признак неполный, has_all_signs: false
    const truncatedRules = Buffer.concat([
      Buffer.from([0xff, 0xff, 0xff, 0xff, 0x45, 5, 0]),
      cstr("custom_only"),
      cstr("1"),
    ]);
    const truncSession = fakeSession([
      modernInfo({ players: 6, bots: 0 }),
      legacyInfo("1.2.3.4:27015"),
      doubtfulPlayers,
      truncatedRules,
    ]);
    const truncReply = await queryServer(truncSession);
    expect("error" in truncReply).toBe(false);
    if (!("error" in truncReply)) {
      expect(truncReply.players_complete).toBe(true);
      const check = await detectFakeSigns(truncSession, truncReply);
      expect(check.fake_signs).not.toContain("drawn_list");
      expect(check.has_all_signs).toBe(false);
    }

    // Пустой RULES (rules: true) -> признак неизвестен, как в parseRuleNames
    const emptyRules = Buffer.from([0xff, 0xff, 0xff, 0xff, 0x45, 0, 0]);
    const emptyRulesSession = fakeSession([
      modernInfo({ players: 6, bots: 0 }),
      legacyInfo("1.2.3.4:27015"),
      doubtfulPlayers,
      emptyRules,
    ]);
    const emptyRulesReply = await queryServer(emptyRulesSession, { rules: true });
    expect("error" in emptyRulesReply).toBe(false);
    if (!("error" in emptyRulesReply)) {
      const check = await detectFakeSigns(emptyRulesSession, emptyRulesReply);
      expect(check.fake_signs).not.toContain("drawn_list");
      expect(check.has_all_signs).toBe(false);
    }

    // ReUnion query_bugfix: пустой 0x44 перед настоящим списком при info.players > 0 -> переспрос
    const retrySession = fakeSession([
      modernInfo({ players: 1, bots: 0 }),
      legacyInfo("1.2.3.4:27015"),
      playersPacket([]),
      playersPacket([{ index: 0, nick: "RealPlayer", frags: 3, seconds: 55 }]),
    ]);
    const retryReply = await queryServer(retrySession, { players: true, listAttempts: 2 });
    expect("error" in retryReply).toBe(false);
    if (!("error" in retryReply)) {
      expect(retryReply.players?.map((p) => p.nick)).toEqual(["RealPlayer"]);
      expect(retryReply.players_complete).toBe(true);
    }

    // ReUnion 2800-байтный обрезанный RULES без sv_* -> rules_complete: false, не drawn_list
    const bigPairs: Buffer[] = [Buffer.from([0xff, 0xff, 0xff, 0xff, 0x45, 38, 0])];
    for (let i = 0; i < 38; i++) {
      bigPairs.push(cstr(`aa_rule_${String(i).padStart(2, "0")}`), cstr("x".repeat(60)));
    }
    const bigTruncRules = Buffer.concat(bigPairs);
    expect(bigTruncRules.length).toBeGreaterThanOrEqual(2500);
    expect(bigTruncRules.length).toBeLessThanOrEqual(2810);
    const reunionTruncSession = fakeSession([
      modernInfo({ players: 6, bots: 0 }),
      legacyInfo("1.2.3.4:27015"),
      doubtfulPlayers,
      bigTruncRules,
    ]);
    const reunionTruncReply = await queryServer(reunionTruncSession, { rules: true });
    expect("error" in reunionTruncReply).toBe(false);
    if (!("error" in reunionTruncReply)) {
      expect(reunionTruncReply.rules_complete).toBe(false);
      const check = await detectFakeSigns(reunionTruncSession, reunionTruncReply);
      expect(check.fake_signs).not.toContain("drawn_list");
      expect(check.has_all_signs).toBe(false);
    }

    // ReUnion-обрезанный RULES через askRuleNames, но с amxmodx_version -> честный сервер, has_all_signs: true
    const realTruncPairs: Buffer[] = [
      Buffer.from([0xff, 0xff, 0xff, 0xff, 0x45, 38, 0]),
      cstr("amxmodx_version"),
      cstr("1.9.0"),
    ];
    for (let i = 0; i < 37; i++) {
      realTruncPairs.push(cstr(`aa_rule_${String(i).padStart(2, "0")}`), cstr("x".repeat(60)));
    }
    const realTruncSession = fakeSession([
      modernInfo({ players: 6, bots: 0 }),
      legacyInfo("1.2.3.4:27015"),
      doubtfulPlayers,
      Buffer.concat(realTruncPairs),
    ]);
    const realTruncReply = await queryServer(realTruncSession, { rules: false });
    expect("error" in realTruncReply).toBe(false);
    if (!("error" in realTruncReply)) {
      const check = await detectFakeSigns(realTruncSession, realTruncReply);
      expect(check.fake_signs).not.toContain("drawn_list");
      expect(check.has_all_signs).toBe(true);
    }

    // Ответ больше 2810 байт не считается обрезкой буфера ReUnion
    const hugePairs: Buffer[] = [Buffer.from([0xff, 0xff, 0xff, 0xff, 0x45, 50, 0])];
    for (let i = 0; i < 50; i++) {
      hugePairs.push(cstr(`aa_rule_${String(i).padStart(2, "0")}`), cstr("x".repeat(60)));
    }
    const hugeBuf = Buffer.concat(hugePairs);
    expect(hugeBuf.length).toBeGreaterThan(2810);
    const hugeSession = fakeSession([
      modernInfo({ players: 6, bots: 0 }),
      legacyInfo("1.2.3.4:27015"),
      doubtfulPlayers,
      hugeBuf,
    ]);
    const hugeReply = await queryServer(hugeSession, { rules: true });
    expect("error" in hugeReply).toBe(false);
    if (!("error" in hugeReply)) {
      expect(hugeReply.rules_complete).toBe(true);
    }
  });
});
