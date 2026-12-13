# Mixing Station MCP

An [MCP](https://modelcontextprotocol.io) server that lets Claude (or any MCP client) see and control an audio mixer through the [Mixing Station](https://mixingstation.app) desktop app's API.

Ask things like *"is anything clipping?"*, *"bring the vocals up 3 dB"*, *"mute channels 9–12"*, *"what's on Mix 3?"*, *"turn on phantom power for input 5"*, or *"recall the Band scene"*.

```
Claude ⇄ MCP client (Claude Code / Desktop) ⇄ this server ⇄ HTTP+WebSocket ⇄ Mixing Station ⇄ mixer network ⇄ desk
```

Developed and tested against Mixing Station connected to an **Allen & Heath SQ-6** (demo mode). Mixing Station's API is the same for every mixer it supports, so the server should work with other desks (X32, Wing, dLive…). Parameter paths do differ between mixers, so use `search_parameters` to find them.

---

## Requirements

- macOS, Windows or Linux with **Mixing Station desktop** (the API is desktop-only)
- **Node.js 22+**
- Mixing Station connected to a mixer (a real one, or the app's demo/offline mode)

## 1. Enable the API in Mixing Station

1. In Mixing Station's start screen, open **global settings** (gear icon).
2. Enable **HTTP REST** and note the port (this guide assumes `8080`).
3. Connect Mixing Station to your mixer.
4. Check: `curl http://localhost:8080/app/state` should return JSON with `"topState": "connected"`.

If you password-protect API write access (global settings → Permissions), see `MS_USER` / `MS_PASSWORD` below.

## 2. Build

```sh
npm install
npm run build
```

## 3. Register with your MCP client

**Claude Code**

```sh
claude mcp add mixing-station -- node /absolute/path/to/mixing-station-mcp/dist/index.js
# with options:
claude mcp add mixing-station -e MS_URL=http://localhost:8080 -e MS_MAX_DELTA_DB=6 -- node /absolute/path/to/mixing-station-mcp/dist/index.js
```

**Claude Desktop**: add this to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "mixing-station": {
      "command": "node",
      "args": ["/absolute/path/to/mixing-station-mcp/dist/index.js"],
      "env": { "MS_URL": "http://localhost:8080" }
    }
  }
}
```

## Configuration

All configuration is through environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `MS_URL` | `http://localhost:8080` | Mixing Station API address. Can be another machine, e.g. `http://10.0.0.5:8080`. |
| `MS_READONLY` | off | `1`/`true`: only read tools are offered; nothing can change the mixer. |
| `MS_MAX_DELTA_DB` | unset | If set (e.g. `6`), any single write can move a dB parameter (fader, send, EQ gain, trim…) by at most this much. Larger moves must be made in steps, including bringing a fader up from off. While set, dB parameters can only be written in `val` format. |
| `MS_USER`, `MS_PASSWORD` | unset | Credentials for password-protected write access. **Untested**: see [Limitations](#limitations--unverified). |
| `MS_TIMEOUT_MS` | `5000` | Per-request timeout. |

## Tools

### Reading

| Tool | What it does |
|---|---|
| `get_status` | **Start here.** Connection state, mixer model, channel layout (types, numbers and global indexes), send destinations, current scene, safety settings. |
| `list_channels` | Every strip (or one type, or chosen channels): label, console name, index, mute, fader dB, colour. |
| `get_channel` | One strip in detail: mute, fader, pan, solo, trim, EQ/dyn/gate on, sends per destination, DCA and mute-group membership, available parameter sections. `sections: ["peq","dyn"]` adds every raw parameter in those sections. |
| `search_parameters` | Find data paths. Keyword search (`"eq gain"`, `"phantom"`, `"reverb decay"`) returns templates like `ch.{n}.peq.bands.{n}.gain`. Path/glob search (`"ch.0.gate"`, `"fx.rack.0.**"`) returns concrete paths. Understands everyday words (fader, mute, compressor, phantom, aux…). |
| `describe_parameter` | Type, unit, range, step and enum options for a path, plus its current value (real and normalized). For a group path, lists its children. |
| `get_parameters` | Read any paths; supports globs (`ch.*.mix.lvl`). Max 500 values. |
| `watch_parameters` | Subscribe for up to 60 s and report every change, e.g. to see what's being moved on the desk. |
| `get_meters` | Sample levels for up to 10 s: peak/average dB per channel (L/R for stereo), optional gate/compressor gain reduction, `active_only` filter. |
| `get_rta` | Sample the real-time analyser: per-band frequency and peak/average dB. |
| `list_scenes` | Stored scenes and the current one. |

### Changing the mixer (not offered when `MS_READONLY` is set)

| Tool | What it does |
|---|---|
| `set_fader` | Set one or more channel faders to a level (`db`) or by a relative amount (`delta_db`); clamped to the fader's range. |
| `set_mute` | Mute or unmute one or more channels. |
| `set_send` | Set a channel's send level (`db`/`delta_db`) and/or on-state to a mix, FX send, matrix or group. |
| `set_parameters` | Set any parameters by path (EQ, dynamics, gate, preamp, phantom, FX, routing, names, colours…). Enum options can be given by name (`"Red"`, `"Lo-Cut"`); booleans accept `on`/`off`. |
| `recall_scene` | Recall a scene by number or name, then wait for the recall to finish. |

Every write tool returns the **previous** and **applied** values, so any change can be undone. The mixer may round values to its own resolution (e.g. -5 dB is applied as -5.04 dB on the SQ).

### Naming channels

Wherever a tool takes a channel you can use:

- an input number: `5` (Input 5)
- type and number: `"Ch 5"`, `"Mix 3"`, `"Aux 3"`, `"FX Return 2"`, `"FX Send 1"`, `"Group 1"`, `"Matrix 2"`, `"DCA 1"`
- `"Main"` / `"LR"`
- the name set on the console: `"Lead Vox"` (exact match, otherwise a unique partial match)
- `"#56"`: the zero-based global index used in data paths

For send destinations a bare number means that Mix (`3` → Mix 3).

## Safety

This server can change a live sound system, so it has several safeguards:

- **Validate, then write.** Every value is checked against the parameter's definition first: type, range, enum options, and text constraints such as the SQ's 6-character ASCII channel names. If any check in a batch fails, nothing is written. If the mixer itself rejects a write partway through a batch, the error lists exactly what had already been applied.
- **Writes are refused unless Mixing Station reports `connected`.**
- **`MS_READONLY`** removes every write tool from the server.
- **`MS_MAX_DELTA_DB`** limits how far a single write can move a level.
- **`recall_scene`** is marked *destructive* in its MCP annotations, so clients that support confirmation will ask before running it.
- Every write is logged to stderr: `set ch.0.mix.lvl = -10 (val, was -90)`.

## Using it on an isolated mixer network

The model needs the internet; the mixer network usually has none. Only the link from the MCP client to Claude needs internet. This server only talks to Mixing Station, normally on `localhost`.

**Recommended: a dual-homed Mac.**
- Connect Ethernet to the mixer network with a static IP on the desk's subnet and **no router/gateway**.
- Use Wi-Fi or a phone hotspot for the internet.
- macOS sends mixer traffic over Ethernet and everything else over Wi-Fi. Nothing is routed between the two networks.

If Mixing Station runs on a separate show machine, point `MS_URL` at it. That machine has to be reachable from the one running Claude.

If the internet drops, the AI stops responding. Mixing Station and the desk carry on unaffected. The server needs no internet access itself.

## How it works

- `src/client.ts`: HTTP client for the REST API.
- `src/socket.ts`: WebSocket client for subscriptions and metering. It opens lazily and reconnects on demand. Each tool call subscribes, collects, then unsubscribes.
- `src/paths.ts`: flattens and searches the parameter tree (about 19,000 paths on an SQ-6).
- `src/channels.ts`: channel layout and name resolution.
- `src/mixer.ts`: shared state and caches, and the single write path that applies validation and safety settings. Caches are cleared automatically when Mixing Station switches mixer or model; channel names are re-read at most every 10 s.
- `src/tools.ts`: the MCP tools and the instructions given to the model.

### API notes

These are verified against Mixing Station on an SQ-6. The public docs don't list endpoints; these come from the API explorer the app serves at its API port.

| Endpoint | Notes |
|---|---|
| `GET /app/state` | `{msg, progress, state, topState}`; `topState` is `connected` when attached to a mixer |
| `GET /app/mixers/current`, `/app/mixers/available` | Current mixer/model; the list of mixer models Mixing Station supports |
| `GET /console/information` | Channel types with `offset`/`count`/`stereo`, colours, `rtaFrequencies`, `dbfsOffset` |
| `GET /console/mixTargets` | Send destinations; `id` is the send slot used in `ch.N.mix.sends.<id>` |
| `GET /console/data/paths` | Whole parameter tree, as nodes `{name, val: [leaf names], child: {…}}` |
| `GET /console/data/definitions2/{path}` | `{value: {type, title, unit, min, max, delta, enums, constraints}}`; `{node: {}}` for a group |
| `GET /console/data/get/{path}/{val\|norm}` | `{format, value}`; 404 `{errorMsg}` for unknown paths |
| `POST /console/data/set/{path}/{val\|norm}` | Body `{format, value}`; returns the applied (rounded) value. Enums need the numeric id. |
| `POST /auth/login`, `GET /auth/info` | Auth; `/auth/info` returns `{roles: ["write"]}` when writes are allowed |
| WebSocket `ws://host:port/` | Envelope `{path, method, body}`. `POST /console/data/subscribe {path, format}` sends current values, then changes, at `/console/data/get/<path>`. `POST /console/metering2/subscribe {id, interval, binary, params: [{type, index}]}` sends frames to `/console/metering2/<id>` as `{v: [[…]]}`; re-subscribing with empty `params` stops it. |

Other details:
- Paths must be URL-encoded (`headamp.0.+48v`).
- Unknown HTTP routes return the web UI as `200 text/html`, so the client checks the content type.
- Mute is the channel's `mix.on` switch (`false` = muted).
- Scenes are `show.items.<i>.name`. Writing `show.load = i` recalls scene `i`, and `show.current`/`show.currentIdx` then follow.
- Meter `index` is the global channel index. Type `1` adds `[gateIn, gateGR, compIn, compGR]` after the level values. RTA is type `10`, index `0`.

## Development

```sh
npm run build        # compile to dist/
npm run dev          # compile in watch mode
npm test             # unit tests + tool tests against an in-process fake Mixing Station
npm run test:live    # integration test against a real Mixing Station at MS_URL (default localhost:8080)
```

`npm run test:live` **writes to the mixer**: Input 1's fader, mute and colour, and one send. It restores the original values afterwards. Use the demo mixer, never a live show.

To try the server interactively: `npx @modelcontextprotocol/inspector node dist/index.js`.

## Limitations / unverified

- **Password-protected writes:** login (`MS_USER`/`MS_PASSWORD`) posts to `/auth/login` and keeps any session cookie. The auth scheme isn't documented and hasn't been tested with a password set.
- **Meter scale:** levels are reported exactly as Mixing Station gives them (dB). `get_meters` also returns the console's `dbfsOffset` (18 on the SQ). How meter values relate to dBFS, and the gate/compressor gain-reduction values, still need checking on a desk with real signal; the demo mixer shows only silence.
- **Choosing the mixer:** the server works with whichever mixer Mixing Station is connected to. No API endpoint for connecting to or switching mixers has been found.
- **Some SQ mixes have no send slot:** the SQ-6 has 12 mixes but only 8 appear as send destinations in `/console/mixTargets` on the demo, probably because of the stereo/mono bus configuration. Sends follow whatever Mixing Station reports.
- OSC is not used; HTTP and WebSocket cover everything it offers.

## Changelog

- **0.1.0**: first version. Status, channels, parameter search/get/set/watch, meters, RTA, scenes, faders, mutes and sends; read-only mode and dB-change limit; fake-server and live tests.
