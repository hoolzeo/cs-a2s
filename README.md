# cs-a2s

Zero-dependency GoldSrc and Source (CS 1.6, HL, CS:S, CS2) A2S query client and batch scanner for Bun.

Features: `A2S_INFO` (`0x49` and `0x6D`, including `os`, `vac`, `version`, `game_desc`, `reported_address`), `A2S_PLAYER` (with Reunion bit 128 `is_bot`), `A2S_RULES` (`latin1` pairs and strict truncated detection), flood-safe `SplitBuffer` (`FRAGMENTS_MAX = 64`), CP1251 + truncated UTF-8 decoding, `UdpPool` (`Bun.udpSocket` with shared rate limit and reply priority), SOCKS5 `UDP ASSOCIATE`, `detectFakeSigns` (`impossible_count`, `drawn_list`), `scanBatch` with spare-exit recheck, and `checkBlackout`.

## Install

```bash
bun add github:hoolzeo/cs-a2s#v1.0.0
```

## Usage

```ts
import { detectFakeSigns, queryServer, UdpPool } from "cs-a2s";

const pool = await UdpPool.open({ sockets: 1 });
const session = pool.session("127.0.0.1:27015");
try {
  const reply = await queryServer(session, { players: true, rules: false });
  if (!("error" in reply)) {
    const fakes = await detectFakeSigns(session, reply);
    console.log(reply.info.name, fakes.fake_signs);
  }
} finally {
  session.close();
  pool.close();
}
```

## Development

```bash
bun install
bun run typecheck
bun test src
```
