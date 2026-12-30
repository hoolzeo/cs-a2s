/**
 * Байты A2S ↔ структуры: сборка запросов INFO, PLAYERS и RULES с челленджем, разбор обеих форм INFO (`0x49` и `0x6D`), списка игроков (с битом 128 Reunion), cvar (имя + значение), челленджа и отказа `0x6C`, склейка фрагментов и чтение имён в CP1251.
 * Сокетов и базы здесь нет. Обрыв ответа — не ошибка, прочитанное остаётся в силе; сервер, не назвавший ботов, получает `null`, а не ноль; сжатый Source-набор фрагментов помечается и не распаковывается.
 */

const WHOLE_HEADER = [0xff, 0xff, 0xff, 0xff];

const INFO_REPLY = 0x49;
const LEGACY_INFO_REPLY = 0x6d;
const PLAYERS_REPLY = 0x44;
const RULES_REPLY = 0x45;
const CHALLENGE_REPLY = 0x41;
const REFUSED_REPLY = 0x6c;

const INFO_REQUEST = 0x54;
const PLAYERS_REQUEST = 0x55;
const RULES_REQUEST = 0x56;

const NO_CHALLENGE = new Uint8Array(WHOLE_HEADER);

// Список на 255 игроков укладывается в десяток фрагментов; без потолка 20 000 мелких вешают разбор на секунды
const FRAGMENTS_MAX = 64;

const INFO_PAYLOAD = "Source Engine Query\0";

const utf8 = new TextDecoder("utf-8", { fatal: true });

// Длиннее трёх байт обрезанный хвост UTF-8 не бывает
const BROKEN_TAIL_MAX = 3;

export const MAX_SLOTS = { goldsrc: 32, source: 128 } satisfies Record<Engine, number>;

export type Engine = "goldsrc" | "source";
export type ServerOs = "linux" | "windows" | "mac";

export type A2sInfo = {
  is_legacy: boolean;
  protocol: number;
  name: string;
  map: string;
  folder: string;
  game_desc: string;
  app_id: number | null;
  engine: Engine;
  players: number;
  slots: number;
  bots: number | null;
  has_password: boolean;
  os: ServerOs | null;
  vac: boolean | null;
  version: string | null;
  reported_address: string | null;
};

export type A2sPlayer = {
  index: number;
  nick: string;
  frags: number;
  seconds: number;
  // Бит 128 в байте `index`: Reunion помечает им ботов прямо в A2S_PLAYER
  is_bot: boolean;
};

// Имя и значение cvar в latin1: один символ на байт ответа (безопасно для `cvars_hash`)
export type A2sRule = {
  name: string;
  value: string;
};

// Запросы

export function buildInfoRequest(challenge?: Uint8Array): Uint8Array {
  const head = new Uint8Array([...WHOLE_HEADER, INFO_REQUEST]);
  const payload = Buffer.from(INFO_PAYLOAD, "latin1");
  return Buffer.concat(challenge ? [head, payload, challenge] : [head, payload]);
}

export function buildPlayersRequest(challenge: Uint8Array = NO_CHALLENGE): Uint8Array {
  return Buffer.concat([new Uint8Array([...WHOLE_HEADER, PLAYERS_REQUEST]), challenge]);
}

export function buildRulesRequest(challenge: Uint8Array = NO_CHALLENGE): Uint8Array {
  return Buffer.concat([new Uint8Array([...WHOLE_HEADER, RULES_REQUEST]), challenge]);
}

// Разбор ответов

export function isWholeReply(datagram: Uint8Array): boolean {
  return datagram.length >= 5 && startsWithWhole(datagram, 0);
}

export function parseChallenge(datagram: Uint8Array): Uint8Array | null {
  if (datagram.length < 9 || datagram[4] !== CHALLENGE_REPLY) return null;
  return datagram.subarray(5, 9);
}

export function parseRefusal(datagram: Uint8Array): string | null {
  if (datagram.length < 5 || datagram[4] !== REFUSED_REPLY) return null;
  return new Cursor(datagram, 5).cstr() ?? "";
}

export function parseInfo(datagram: Uint8Array): A2sInfo | null {
  if (datagram.length < 6 || !isWholeReply(datagram)) return null;
  if (datagram[4] === INFO_REPLY) return parseModernInfo(new Cursor(datagram, 5));
  if (datagram[4] === LEGACY_INFO_REPLY) return parseLegacyInfo(new Cursor(datagram, 5));
  return null;
}

export function parsePlayers(
  datagram: Uint8Array,
): { players: A2sPlayer[]; is_complete: boolean } | null {
  if (datagram.length < 6 || !isWholeReply(datagram) || datagram[4] !== PLAYERS_REPLY) return null;

  const cursor = new Cursor(datagram, 5);
  const declared = cursor.u8() ?? 0;
  const players: A2sPlayer[] = [];

  for (let read = 0; read < declared; read++) {
    const index = cursor.u8();
    const nick = cursor.cstr();
    const frags = cursor.i32();
    const seconds = cursor.f32();
    if (index === null || nick === null || frags === null || seconds === null) {
      return { players, is_complete: false };
    }

    players.push({
      index,
      nick,
      frags,
      seconds: Number.isFinite(seconds) ? seconds : 0,
      is_bot: (index & 0x80) !== 0,
    });
  }

  return { players, is_complete: true };
}

export function parseRules(datagram: Uint8Array): A2sRule[] | null {
  if (datagram.length < 7 || !isWholeReply(datagram) || datagram[4] !== RULES_REPLY) return null;

  const cursor = new Cursor(datagram, 5);
  const declared = cursor.u16() ?? 0;
  const rules: A2sRule[] = [];

  for (let read = 0; read < declared; read++) {
    const name = cursor.bytes();
    const value = cursor.bytes();
    if (name === null || value === null) break;

    rules.push({
      name: Buffer.from(name).toString("latin1"),
      value: decodeName(value),
    });
  }

  return rules;
}

export function parseRuleNamesWithStatus(
  datagram: Uint8Array,
): { names: Set<string>; is_complete: boolean } | null {
  if (datagram.length < 7 || !isWholeReply(datagram) || datagram[4] !== RULES_REPLY) return null;

  const cursor = new Cursor(datagram, 5);
  const declared = cursor.u16() ?? 0;
  const names = new Set<string>();
  let last = "";

  for (let read = 0; read < declared; read++) {
    const name = cursor.bytes();
    const value = cursor.bytes();
    if (name === null || value === null) {
      return names.size ? { names, is_complete: false } : null;
    }
    last = Buffer.from(name).toString("latin1");
    names.add(last);
  }

  if (!names.size) return null;
  // ReUnion обрезает RULES на буфере 2800 байт (+заголовок) по алфавиту, первыми пропадают `sv_*`
  return { names, is_complete: !isLikelyReunionTruncated(datagram.length, last) };
}

export function parseRuleNames(datagram: Uint8Array): Set<string> | null {
  const res = parseRuleNamesWithStatus(datagram);
  return res && res.is_complete ? res.names : null;
}

export function isLikelyReunionTruncated(byteLength: number, lastName: string): boolean {
  return byteLength >= 2500 && byteLength <= 2810 && lastName.toLowerCase() < "sv_z";
}

export class SplitBuffer {
  is_compressed = false;

  private requestId: number | null = null;
  private layout: SplitLayout;
  private fragments: Uint8Array[] = [];

  constructor(engine: Engine) {
    this.layout = engine;
  }

  push(datagram: Uint8Array): Uint8Array | null {
    if (datagram.length < 10 || !startsWithSplit(datagram)) return null;

    const view = new DataView(datagram.buffer, datagram.byteOffset, datagram.byteLength);
    const id = view.getUint32(4, true);

    if (this.requestId !== id) {
      this.requestId = id;
      this.fragments = [];
    }

    const detected = detectLayout(datagram);
    if (detected) this.layout = detected;

    // Старший бит номера набора у Source означает bzip2-сжатие (83 байта → 64 МиБ)
    if (this.layout !== "goldsrc" && id & 0x80000000) {
      this.is_compressed = true;
      return null;
    }

    if (this.fragments.length >= FRAGMENTS_MAX) return null;
    this.fragments.push(datagram);

    return this.assemble();
  }

  private assemble(): Uint8Array | null {
    const parts: (Uint8Array | null)[] = [];
    let total = 0;

    for (const fragment of this.fragments) {
      const { index, count, head } = readFragmentHeader(fragment, this.layout);
      if (count === 0 || index >= count || fragment.length < head) continue;

      if (total !== count) {
        total = count;
        parts.length = 0;
        parts.push(...Array<Uint8Array | null>(count).fill(null));
      }

      parts[index] = fragment.subarray(head);
    }

    if (!total || parts.some((part) => part === null)) return null;

    const whole = Buffer.concat(parts as Uint8Array[]);
    return isWholeReply(whole) ? whole : null;
  }
}

// Приватное

type SplitLayout = Engine | "source-nosize";

function parseModernInfo(cursor: Cursor): A2sInfo | null {
  const protocol = cursor.u8();
  const name = cursor.cstr();
  const map = cursor.cstr();
  const folder = cursor.cstr();
  const game_desc = cursor.cstr();
  const app_id = cursor.u16();
  const players = cursor.u8();
  const slots = cursor.u8();
  const bots = cursor.u8();

  const read =
    protocol !== null &&
    name !== null &&
    map !== null &&
    folder !== null &&
    game_desc !== null &&
    app_id !== null &&
    players !== null &&
    slots !== null &&
    bots !== null;
  if (!read) return null;

  const tail = readTail(cursor);
  const vacByte = tail.complete ? cursor.u8() : null;
  const version = vacByte !== null ? cursor.cstr() : null;

  return {
    is_legacy: false,
    protocol,
    name,
    map,
    folder,
    game_desc,
    app_id,
    engine: engineOf(protocol, app_id),
    players,
    slots,
    bots,
    has_password: tail.has_password,
    os: tail.os,
    vac: vacByte === null ? null : vacByte === 1,
    version: version || null,
    reported_address: null,
  };
}

function parseLegacyInfo(cursor: Cursor): A2sInfo | null {
  const address = cursor.cstr();
  const name = cursor.cstr();
  const map = cursor.cstr();
  const folder = cursor.cstr();
  const game_desc = cursor.cstr();
  const players = cursor.u8();
  const slots = cursor.u8();
  const protocol = cursor.u8();

  const read =
    address !== null &&
    name !== null &&
    map !== null &&
    folder !== null &&
    game_desc !== null &&
    players !== null &&
    slots !== null &&
    protocol !== null;
  if (!read) return null;

  const tail = readTail(cursor);
  const legacy = tail.complete ? readLegacyExtras(cursor) : { vac: null, bots: null };

  return {
    is_legacy: true,
    protocol,
    name,
    map,
    folder,
    game_desc,
    app_id: null,
    engine: "goldsrc",
    players,
    slots,
    bots: legacy.bots,
    has_password: tail.has_password,
    os: tail.os,
    vac: legacy.vac,
    version: null,
    reported_address: address,
  };
}

function readTail(cursor: Cursor): { complete: boolean; has_password: boolean; os: ServerOs | null } {
  const serverType = cursor.u8();
  const environment = cursor.u8();
  const visibility = cursor.u8();
  if (serverType === null || environment === null || visibility === null) {
    return { complete: false, has_password: false, os: parseOs(environment) };
  }

  return { complete: true, has_password: visibility === 1, os: parseOs(environment) };
}

function parseOs(byte: number | null): ServerOs | null {
  if (byte === 0x6c || byte === 0x4c) return "linux"; // 'l' / 'L'
  if (byte === 0x77 || byte === 0x57) return "windows"; // 'w' / 'W'
  if (byte === 0x6d || byte === 0x6f) return "mac"; // 'm' / 'o'
  return null;
}

function readLegacyExtras(cursor: Cursor): { vac: boolean | null; bots: number | null } {
  const hasMod = cursor.u8();
  if (hasMod === null) return { vac: null, bots: null };

  if (hasMod === 1) {
    const ok =
      cursor.bytes() !== null &&
      cursor.bytes() !== null &&
      cursor.u8() !== null &&
      cursor.u32() !== null &&
      cursor.u32() !== null &&
      cursor.u8() !== null &&
      cursor.u8() !== null;
    if (!ok) return { vac: null, bots: null };
  }

  const vac = cursor.u8();
  const bots = cursor.u8();
  return { vac: vac === null ? null : vac === 1, bots };
}

function engineOf(protocol: number, appId: number): Engine {
  const goldsrc = protocol === 47 || protocol === 48 || appId === 10 || appId === 70;
  return goldsrc ? "goldsrc" : "source";
}

function readFragmentHeader(
  fragment: Uint8Array,
  layout: SplitLayout,
): { index: number; count: number; head: number } {
  if (layout === "goldsrc") {
    const packed = fragment[8] ?? 0;
    return { index: packed >> 4, count: packed & 0x0f, head: 9 };
  }

  const head = layout === "source" ? 12 : 10;
  return { index: fragment[9] ?? 0, count: fragment[8] ?? 0, head };
}

function detectLayout(fragment: Uint8Array): SplitLayout | null {
  if (startsWithWhole(fragment, 9)) return "goldsrc";
  if (startsWithWhole(fragment, 12)) return "source";
  if (startsWithWhole(fragment, 10)) return "source-nosize";
  return null;
}

function startsWithWhole(datagram: Uint8Array, at: number): boolean {
  if (datagram.length < at + 4) return false;
  return WHOLE_HEADER.every((byte, shift) => datagram[at + shift] === byte);
}

function startsWithSplit(datagram: Uint8Array): boolean {
  return (
    datagram[0] === 0xfe && datagram[1] === 0xff && datagram[2] === 0xff && datagram[3] === 0xff
  );
}

class Cursor {
  private view: DataView;

  constructor(
    private datagram: Uint8Array,
    private at = 0,
  ) {
    this.view = new DataView(datagram.buffer, datagram.byteOffset, datagram.byteLength);
  }

  u8(): number | null {
    if (this.at + 1 > this.datagram.length) return null;
    return this.datagram[this.at++]!;
  }

  u16(): number | null {
    if (this.at + 2 > this.datagram.length) return null;
    const value = this.view.getUint16(this.at, true);
    this.at += 2;
    return value;
  }

  u32(): number | null {
    if (this.at + 4 > this.datagram.length) return null;
    const value = this.view.getUint32(this.at, true);
    this.at += 4;
    return value;
  }

  i32(): number | null {
    if (this.at + 4 > this.datagram.length) return null;
    const value = this.view.getInt32(this.at, true);
    this.at += 4;
    return value;
  }

  f32(): number | null {
    if (this.at + 4 > this.datagram.length) return null;
    const value = this.view.getFloat32(this.at, true);
    this.at += 4;
    return value;
  }

  bytes(): Uint8Array | null {
    if (this.at >= this.datagram.length) return null;
    const start = this.at;
    while (this.at < this.datagram.length && this.datagram[this.at] !== 0) this.at++;
    const slice = this.datagram.subarray(start, this.at);
    this.at = Math.min(this.at + 1, this.datagram.length);
    return slice;
  }

  cstr(): string | null {
    const slice = this.bytes();
    return slice === null ? null : decodeName(slice);
  }
}

export function decodeName(bytes: Uint8Array): string {
  try {
    return utf8.decode(bytes);
  } catch {
    // Не UTF-8 целиком — пробуем срезать обрезанный хвост, затем CP1251
  }

  for (let cut = 1; cut <= BROKEN_TAIL_MAX && cut < bytes.length; cut++) {
    const tail = bytes.subarray(bytes.length - cut);
    if (!isTruncatedUtf8Tail(tail)) continue;
    const prefix = bytes.subarray(0, bytes.length - cut);
    // Одиночный байт 0xC2..0xDF после чистого ASCII неотличим от CP1251 (например `Server Ф`) — режем только если хвост длиннее или в префиксе уже есть UTF-8
    if (tail.length === 1 && !prefix.some((byte) => byte >= 0x80)) continue;
    try {
      return utf8.decode(prefix);
    } catch {
      // Дефект глубже хвоста
    }
  }

  return fromCp1251(bytes);
}

function isTruncatedUtf8Tail(tail: Uint8Array): boolean {
  const lead = tail[0]!;
  let expected = 0;
  if (lead >= 0xc2 && lead <= 0xdf) expected = 2;
  else if (lead >= 0xe0 && lead <= 0xef) expected = 3;
  else if (lead >= 0xf0 && lead <= 0xf4) expected = 4;
  else return false;
  if (tail.length >= expected) return false;
  for (let i = 1; i < tail.length; i++) {
    if ((tail[i]! & 0xc0) !== 0x80) return false;
  }
  return true;
}

const CP1251_HIGH =
  "ЂЃ‚ѓ„…†‡€‰Љ‹ЊЌЋЏђ‘’“”•–—\u0098™љ›њќћџ" +
  "\u00a0ЎўЈ¤Ґ¦§Ё©Є«¬\u00ad®Ї°±Ііґµ¶·ё№є»јЅѕї" +
  "АБВГДЕЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯ" +
  "абвгдежзийклмнопрстуфхцчшщъыьэюя";

function fromCp1251(bytes: Uint8Array): string {
  let name = "";
  for (const byte of bytes) {
    name += byte < 0x80 ? String.fromCharCode(byte) : CP1251_HIGH[byte - 0x80]!;
  }
  return name;
}
