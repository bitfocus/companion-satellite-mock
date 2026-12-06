# Satellite API — implementation notes

**The spec is [companion.free/for-developers/Satellite-API](https://companion.free/for-developers/Satellite-API)**
(source: [`bitfocus/website/for-developers/Satellite-API.md`](https://github.com/bitfocus/website/blob/main/for-developers/Satellite-API.md)).
It covers API 1.14; 1.15–1.17 are described in the Companion source and in `@companion-app/satellite-protocol`'s changelog (its `constants` module). Read it for the protocol; do not duplicate it here.

This file holds only what the spec reasonably leaves out but a _server_ reimplementation must match:
wire quirks, exact bounds, exact error strings, liveness timing, and the version→capability matrix
the mock's version knob is built on. Read out of the Companion source at commit
[`3d76cba`](https://github.com/bitfocus/companion/commit/3d76cbadedab21d5dc7e14d3b332557248513b1a)
(2026-08-21):

- `companion/lib/Service/Satellite/SatelliteApi.ts` — dispatch, handshake, validation
- `companion/lib/Service/Satellite/SatelliteRenderUtil.ts` — style/bitmap args
- `companion/lib/Surface/IP/Satellite.ts` — outbound message construction
- `companion/lib/Service/SatelliteTcp.ts` / `SatelliteWebsocket.ts` — transports, timeouts
- `companion/lib/Resources/Util.ts` — `parseLineParameters`, `isTruthy`, `isFalsey`

The JSON schemas are published as assets and should be consumed directly rather than retyped:
[`satellite-surface.schema.json`](https://github.com/bitfocus/companion/blob/main/assets/satellite-surface.schema.json)
and [`satellite-config-fields.schema.json`](https://github.com/bitfocus/companion/blob/main/assets/satellite-config-fields.schema.json).

**Acceptance criterion for the mock's protocol layer is "matches upstream source", not "matches this
file".** Re-pin the commit whenever this is refreshed.

---

## 1. Wire quirks

Each of these is a test case in `packages/protocol`.

1. **Trailing space before the newline on every emitted line.** `sendMessage` joins its chunks with
   `' '` and pushes `'\n'` as the final chunk, so Companion emits `KEY-STATE DEVICEID="x" KEY=0 \n`.
2. **Only a trailing `\r` is stripped** from an inbound line. A `\r` anywhere else stays in the line.
   (Changed upstream in 2026: Companion used to strip the first `\r` wherever it was.)
3. **`=` splits on the first occurrence only** — the remainder is the value. (Fixed upstream in 2026;
   a `split('=', 2)` corrupts base64 padding and `data:` URLs.)
4. **Quotes are stripped anywhere in a fragment**, not just at the ends: `KEY="1"2` → `12`.
5. **`\` escapes the following character** verbatim, wherever it appears.
6. **A fragment with no `=` becomes `true`** (a bare flag).
7. **Booleans are always emitted as `1`/`0`**, and accepted as `true`/`false`/`1`/`0`.
8. **`PING`'s payload is the raw unparsed remainder of the line**, echoed as-is into `PONG`.
9. **`Device exists elsewhere` is sent to the _existing_ socket**, not to the one that asked. The
   requesting socket gets no reply at all, and the holder keeps its device — the newcomer does not
   take it over. Verified against upstream `SatelliteApi.ts`, which returns immediately after
   messaging the holder. This server defaults to a friendlier behaviour here; see
   [sessions.md](./sessions.md#a-device-id-that-is-already-in-use), and use `?duplicates=strict` for
   upstream's exact silence.
10. **`Line too long` is emitted as `ERROR ERROR MESSAGE="Line too long"`** — `messageName` is
    `'ERROR'` _and_ the status is `'ERROR'`.
11. **`BITMAPS=1`, any non-numeric truthy value, or a number `<5` all mean 72 px.**
12. **`FONT_SIZE` may be the literal string `auto`**, not just a number.
13. **`LEDS` ignores the negotiated `BITMAP_FORMAT`** — always raw RGB, never a data URL.
14. **`DIRECTION=0` means −1**, not 0.
15. **Command names are matched case-insensitively** (`cmd.toUpperCase()`); parameter keys are not.
16. **Outbound strings are quoted with `\` and `"` escaped**, and a value containing a newline is
    refused rather than sent. (Changed upstream in 2026: Companion used to send values unescaped.)
    The raw sender in the web UI writes the operator's text without any escaping, so it refuses
    quotes and newlines itself.
17. **`Number('')` is `0`, so `parseKeyParam('')` resolves to key 0.** Latent rather than
    observable: the command handlers reject a falsey `KEY` with `Missing KEY` before reaching the
    parser. Worth knowing before moving that guard.
18. **Parsed params live on a null-prototype object** and keys in `BANNED_PROPS` (`__proto__` and
    friends) are dropped — a prototype-pollution guard worth keeping.

## 2. Bounds

| Thing                     | Upstream value                                             | Constant                   |
| ------------------------- | ---------------------------------------------------------- | -------------------------- |
| Receive buffer / max line | 2 MB, then `Line too long` + destroy                       | `UPSTREAM_MAX_LINE_LENGTH` |
| `KEYS_TOTAL`              | 1 … 2000                                                   | `MAX_KEYS_TOTAL`           |
| `KEYS_PER_ROW`            | 1 … 1000                                                   | `MAX_KEYS_PER_ROW`         |
| `SUBID` charset           | `/^[a-zA-Z0-9\-/]+$/`                                      | —                          |
| Control id charset        | `/^[a-zA-Z0-9\-/]+$/`                                      | —                          |
| `LOCATION`                | `/^(\d+)\/(\d+)\/(\d+)$/`                                  | —                          |
| `PINCODE-KEY` `KEY`       | 0 … 9                                                      | —                          |
| LED `segments`            | 1 … 200                                                    | schema                     |
| Reserved id prefixes      | `emulator:`, `group:` rejected for `DEVICEID` and `SERIAL` | —                          |

The mock deliberately tightens some of these; see [security.md](./security.md#limits). The line
length can be raised back to upstream's with `MAX_LINE_BYTES`. The other caps (512 rendered
controls, 4 devices and 64 subscriptions per connection) are fixed.

## 3. Error strings

Stable, and worth asserting on verbatim:

`Missing DEVICEID` · `Missing PRODUCT_NAME` · `Reserved DEVICEID` · `Reserved SERIAL` ·
`Device already added` · `Device exists elsewhere` · `Invalid LAYOUT_MANIFEST` · `Invalid KEYS_TOTAL` ·
`Invalid KEYS_PER_ROW` · `Invalid VARIABLES` · `Invalid CONFIG_FIELDS` · `Device not found` ·
`Missing KEY` · `Invalid KEY` · `Missing PRESSED` · `Missing CONTROLID` · `Unknown CONTROLID` ·
`Missing DIRECTION` · `Missing VARIABLE` · `Missing VALUE` · `Missing UPDATE_URL` ·
`Subscriptions not enabled` · `Missing SUBID` · `Invalid SUBID` · `SUBID already in use` ·
`Unknown SUBID` · `Missing LOCATION` · `Invalid LOCATION` · `Invalid STYLE` · `Line too long` ·
`Missing APPEARANCE` · `Invalid APPEARANCE: <reason>` · `Invalid ENCODING` · `Invalid VALUE` ·
`Invalid BYTES` · `Missing BITMAP_ID` · `Unknown command: X`

`Invalid APPEARANCE` carries a reason: `it is not base64 encoded JSON`, `it is missing controls: a, b`,
or zod's own description of what failed the schema, folded onto one line.

## 4. Liveness

|                                | Value                                                        |
| ------------------------------ | ------------------------------------------------------------ |
| TCP idle timeout               | `socket.setTimeout(5000)` → `destroy()`                      |
| WebSocket idle timeout         | 3 s interval, `terminate()` if >5 s since last inbound frame |
| Reference client ping interval | **100 ms**                                                   |
| Reference client tolerance     | 15 unacked pings, with a 1 s "recently heard from" allowance |

The spec recommends pinging every 2 s; the real client pings at 10 Hz. **Rate limits must be tuned
against the real client, not the recommendation.**

The WebSocket transport is _not_ message-per-frame: Companion appends frame text to a receive buffer
and splits on `\n`. Companion happens to write one line per frame, but that is not a guarantee — which
is exactly why the mock's framing chaos tool (split/coalesce) is high value.

## 5. Behaviours the spec states loosely

- **`CAPS` exists only from 1.10.0.** Per the spec, clients should decide whether a feature _exists_
  from `ApiVersion`, and consult `CAPS` only for features that may be conditionally disabled within a
  version that supports them. The mock's version profiles must honour that split.
- **Toggling a capability closes connections.** Upstream force-closes every satellite socket when
  `satellite_subscriptions_enabled` changes, so clients reconnect and re-read `CAPS`. In the mock
  the version and capabilities are chosen per connection by URL, so a client sees new ones the same
  way: by reconnecting, which the Network tab's Force disconnect triggers.
- **`DEVICE-CONFIG` is pushed once immediately after `ADD-DEVICE OK`** (when `CONFIG_FIELDS` were
  declared), then again on every change.
- **`VARIABLE-VALUE` is debounced** upstream (5 ms, max 20 ms) and only sent when the value actually
  changed. _The mock does not debounce:_ it sends every value its scenario produces.
- **Subscribing to an empty location is valid** — `OK`, then a `SUB-STATE` for an empty button.
- **`LOCATION` is sent for all button types but is not always known**, so it is genuinely optional.
- **`NONSQUARE=0` does not forbid non-square controls** in advanced layouts; it means Companion pads
  to square with black borders. _The mock does not pad yet:_ it renders at the requested size. See
  TODO.md.
- **`full-ring` LED mode falls back to `simple`** when the button's gauge is not actually a ring, and
  deadzone segments are black. An absent `LEDS` field means "all off", not "unchanged".
- **`CHANGE-PAGE` is silently ignored** when the user has disabled page changes for the surface —
  Companion always answers `OK`.
- **`DEVICE-APPEARANCE` is all or nothing.** One that does not place every control of the layout
  is refused whole. It applies to legacy surfaces too, whose control ids are `row/column`.
- **`BITMAP-CACHE BYTES=0` purges**, and sends `BITMAP-EVICT ALL=1` first whenever a cache existed —
  even an empty one. A resize that evicts everything also says `ALL=1` rather than listing ids.
  **`BITMAP-COST` is never answered** except with an error. The server decides what the client holds,
  so a `BITMAP_ID` alone on a `KEY-STATE`/`SUB-STATE` never refers to a bitmap the client lacks.
  _The mock caps the budget at 256 MiB_, and does not apply Companion's animation heuristic (it has no
  animations, only scenarios redrawing).
- **`ENCODING` and `VARIABLE_ENCODING` are ignored before 1.16**, and an unknown `VARIABLE_ENCODING`
  means `string`; only an unknown `ENCODING` on `SET-VARIABLE-VALUE` is an error.
  `VARIABLE-VALUE` carries `ENCODING=json` only to a device that opted in.
- **`CONTROL-EVENT` follows the `KEY-PRESS OK`**, as Companion replies before running actions. One
  `press` per physical press; the release sends nothing. Unknown names in `CONTROL_EVENTS` are dropped.
  _The mock has no buttons_, so it behaves as though every control had a press group and a
  run-while-held group: `press` on every key-down, and `hold` once a key stays down 500 ms.
- **`FIRMWARE-UPDATE-INFO` produces nothing on the wire but the `OK`.** Companion just shows an
  indicator in its own UI. The mock's web UI is therefore the _only_ place a client author can
  confirm it was sent correctly, so it must be reported there prominently.

## 6. Version → capability matrix

Drives `capabilitiesFor()` and the `?api=` URL option. Companion-version column is from the spec.

| API    | Companion | Gate this in the profile                                                                                                                                 |
| ------ | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1.0.0  | —         | baseline                                                                                                                                                 |
| 1.1.0  | —         | `KEY-STATE` gains `TYPE`, `PRESSED`                                                                                                                      |
| 1.2.0  | —         | `DEVICEID` included on errors                                                                                                                            |
| 1.3.0  | —         | `KEY-ROTATE` accepted                                                                                                                                    |
| 1.4.0  | v3.0+     | `TEXT_STYLE` flag, `FONT_SIZE` arg                                                                                                                       |
| 1.5.0  | v3.2+     | `BITMAPS` as a pixel size                                                                                                                                |
| 1.5.1  | —         | grid size limits lifted                                                                                                                                  |
| 1.6.0  | —         | `row/column` key notation; `TEXTCOLOR`; `COLORS` format choice; >32 keys                                                                                 |
| 1.7.0  | v3.4+     | `VARIABLES`/`SET-VARIABLE-VALUE`/`VARIABLE-VALUE`; `BRIGHTNESS` opt-out                                                                                  |
| 1.7.1  | —         | `VARIABLE` echoed in the `SET-VARIABLE-VALUE OK`                                                                                                         |
| 1.8.0  | v4.0+     | `PINCODE_LOCK`, `PINCODE-KEY`, `LOCKED-STATE`                                                                                                            |
| 1.9.0  | v4.2+     | `LAYOUT_MANIFEST`, `CONTROLID` addressing                                                                                                                |
| 1.10.0 | v4.3+     | `CAPS`; subscriptions; `LOCATION`; `SERIAL`/`SERIAL_IS_UNIQUE`; `CONFIG_FIELDS`/`DEVICE-CONFIG`; `CAN_CHANGE_PAGE`/`CHANGE-PAGE`; `FIRMWARE-UPDATE-INFO` |
| 1.10.1 | —         | `ROTATION` on `LOCKED-STATE`                                                                                                                             |
| 1.11.0 | v5.0+     | `NONSQUARE` in `CAPS`                                                                                                                                    |
| 1.12.0 | v5.0+     | `BITMAP_FORMATS` in `CAPS`, `BITMAP_FORMAT` on `ADD-DEVICE`/`ADD-SUB`                                                                                    |
| 1.13.0 | v5.1+     | `leds` style preset, `LEDS` arg (no `CAPS` flag — gated on `ApiVersion` alone)                                                                           |
| 1.14.0 | v5.1+     | signed multi-step `DIRECTION`, `ROTARY_AMOUNT` in `CAPS`                                                                                                 |
| 1.15.0 | v5.2+     | `DEVICE-APPEARANCE`                                                                                                                                      |
| 1.16.0 | v5.2+     | `BITMAP_CACHE` in `CAPS`, `BITMAP-CACHE`/`BITMAP-COST`/`BITMAP-EVICT`, `BITMAP_ID`; `ENCODING`/`VARIABLE_ENCODING` for JSON variable values              |
| 1.17.0 | v5.2+     | `CONTROL_EVENTS` on `ADD-DEVICE`, `CONTROL-EVENT`                                                                                                        |

Selecting an API version in the UI must therefore change real behaviour: at 1.6.0 the mock sends no
`CAPS` at all, no `LOCATION`, no `LEDS`, rejects `ADD-SUB`, streams `rgb` only, and clamps rotation
to ±1.

## 7. Choosing a bitmap format

**Negotiate `png` or `webp` if your client can decode them, and fall back to `rgb` only if it
can't.** For one 72×72 button, `rgb` is 15552 bytes on the wire and `png` about 1100. For a 32-key
surface redrawing every button 30 times a second:

| format | on the wire            | server CPU     |
| ------ | ---------------------- | -------------- |
| `rgb`  | 14.9 MB/s (119 Mbit/s) | 2.9% of a core |
| `png`  | 1.1 MB/s (8.7 Mbit/s)  | 39% of a core  |

PNG costs the server more to encode, but it saves over 100 Mbit/s per surface, and that cost is the
cacheable side: identical buttons encode nothing at all, while the bytes go out every time. `rgb` at
that rate rules out anything but a LAN. Measure it yourself with `node scripts/bench-render.mjs`.

`rgb` is the image composited onto black, with no alpha channel. `png` and `webp` keep the alpha
channel; the mock's buttons are always fully opaque.
