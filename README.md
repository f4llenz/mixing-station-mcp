# Mixing Station MCP

An [MCP](https://modelcontextprotocol.io) server that lets Claude (or any MCP client) see and control an audio mixer through the [Mixing Station](https://mixingstation.app) desktop app's API.

Ask things like *"is anything clipping?"*, *"bring the vocals up 3 dB over 5 seconds"*, *"mute channels 9–12"*, *"what's on Mix 3?"*, *"copy the EQ from channel 1 to channels 2–4"*, *"snapshot the desk before we start"*, *"put the drums on an IDCA"*, *"find the SQ on the network and connect"*, or *"recall the Band scene"*.

```
Claude ⇄ MCP client (Claude Code / Desktop) ⇄ this server ⇄ HTTP+WebSocket ⇄ Mixing Station ⇄ mixer network ⇄ desk
```

Developed and tested against Mixing Station 3.3.0 connected to an **Allen & Heath SQ-6** (demo/offline mode). Mixing Station's API is the same for every mixer it supports, so the server should work with other desks (X32, Wing, dLive…). Parameter paths do differ between mixers, so use `search_parameters` to find them.

It covers the whole Mixing Station API, except the endpoints listed under [Not used](#not-used).

## Compatibility

| | Version |
|---|---|
| **Mixing Station API** (`info.version` in `/openapi.json`) | **1.2** |
| Mixing Station app tested | 3.3.0 (macOS) |
| Mixer tested | Allen & Heath SQ-6 (offline/demo mode) |

This server is current with **Mixing Station API 1.2**. To check which version your app serves:

```sh
curl -s http://localhost:8080/openapi.json | jq -r .info.version
```

If it reports a newer version, the server will probably still work, but new endpoints won't have tools yet. When support for a new API version is added, this table and the [changelog](#changelog) are updated.

## Disclaimer

> **Use at your own risk.** This software is provided "as is", without warranty of any kind. It lets an AI model change a live mixer, including levels, phantom power, routing and whole-desk state. A wrong change can cause sudden loud sound or feedback, which can damage speakers, other equipment or hearing. The author is not responsible for any damage to hardware, loss of data or settings, injury, or disrupted performances that result from using this MCP server, whether caused by the software, the AI model, Mixing Station or the mixer. Test with Mixing Station's offline mode first. Keep a person at the desk whenever it's connected to a live system. The server is read-only unless you turn writes on (`MS_READONLY=0`); for shows, consider leaving it read-only or setting `MS_MAX_DELTA_DB`.

---

## Requirements

- macOS, Windows or Linux with **Mixing Station desktop** (the API is desktop-only)
- **Node.js 22+**
- Mixing Station running, ideally connected to a mixer (a real one, or the app's offline/demo mode). The server can also find, connect to and switch mixers itself.

## 1. Enable the API in Mixing Station

1. In Mixing Station's start screen, open **global settings** (gear icon).
2. Enable **HTTP REST** and note the port (this guide assumes `8080`).
3. Check: `curl http://localhost:8080/app/state` should return JSON.

If you password-protect API write access (global settings → Permissions), set `MS_USER` / `MS_PASSWORD` (below).

## 2. Build

```sh
npm install
npm run build
```

## 3. Register with your MCP client

**Claude Code**

```sh
# read-only (the default): Claude can look at the mixer but not change it
claude mcp add --scope user mixing-station -- node /absolute/path/to/mixing-station-mcp/dist/index.js
# allow changes, limited to 6 dB per write:
claude mcp add --scope user mixing-station -e MS_READONLY=0 -e MS_MAX_DELTA_DB=6 -- node /absolute/path/to/mixing-station-mcp/dist/index.js
```

After rebuilding, restart the Claude Code session to pick up changes.

**Claude Desktop**: add this to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "mixing-station": {
      "command": "node",
      "args": ["/absolute/path/to/mixing-station-mcp/dist/index.js"],
      "env": { "MS_URL": "http://localhost:8080", "MS_READONLY": "0" }
    }
  }
}
```

Leave out `"MS_READONLY": "0"` to keep the server read-only.

## Configuration

All configuration is through environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `MS_URL` | `http://localhost:8080` | Mixing Station API address. Can be another machine, e.g. `http://10.0.0.5:8080`. |
| `MS_READONLY` | **on** | Read-only by default: only reading tools are offered, so nothing can change the mixer, the app or snapshots. Set `0`/`false`/`no`/`off` to allow changes. Any other value is an error. |
| `MS_MAX_DELTA_DB` | unset | If set (e.g. `6`), any single write can move a dB parameter (fader, send, EQ gain, trim, IDCA…) by at most this much, in either format (0–1 writes are converted to dB first). Larger moves must be made in steps, including bringing a fader up from off. Doesn't apply to scene recalls, snapshot restores or channel copies. |
| `MS_USER`, `MS_PASSWORD` | unset | Credentials for password-protected API write access. The server logs in (`POST /auth/login`) and sends the token as `Authorization: Bearer …`; the WebSocket logs in on each connection. |
| `MS_SNAPSHOT_DIR` | `~/.mixing-station-mcp/snapshots` | Where mixer snapshots are saved. |
| `MS_AUTO_SNAPSHOT` | on | `0`/`false` turns off the automatic safety snapshots taken before scene recalls, snapshot restores, channel copies and disconnects. |
| `MS_AUTO_SNAPSHOT_KEEP` | `20` | How many automatic snapshots to keep; older ones are deleted. Snapshots you take yourself are never deleted automatically. |
| `MS_TIMEOUT_MS` | `5000` | Per-request timeout. |

## Tools

Tools marked ✎ change something. They're only offered when changes are allowed (`MS_READONLY=0`); in the default read-only mode, `get_status` explains how to turn them on.

### Status and channels

| Tool | What it does |
|---|---|
| `get_status` | **Start here.** Connection state, mixer model, channel layout (types, numbers and global indexes), send destinations, current scene, API access roles, mixer users, safety settings. |
| `list_channels` | Every strip (or one type, or chosen channels): label, console name, index, mute, fader dB, colour. |
| `get_channel` | One strip in detail: mute, fader, pan, solo, trim, EQ/dyn/gate on, sends per destination, DCA and mute-group membership, available parameter sections. `sections: ["peq","dyn"]` adds every raw parameter in those sections. |
| ✎ `set_fader` | Set one or more channel faders to a level (`db`) or by a relative amount (`delta_db`), instantly or as a timed fade (`fade_ms`); clamped to the fader's range. |
| ✎ `set_mute` | Mute or unmute one or more channels. |
| ✎ `set_send` | Set a channel's send level (`db`/`delta_db`, optional `fade_ms`) and/or on-state to a mix, FX send, matrix or group. |

### Any parameter

| Tool | What it does |
|---|---|
| `search_parameters` | Find data paths. Keyword search (`"eq gain"`, `"phantom"`, `"reverb decay"`) returns templates like `ch.{n}.peq.bands.{n}.gain`, plus related Mixing Station categories. Path/glob search (`"ch.0.gate"`, `"fx.rack.0.**"`) returns concrete paths. Understands everyday words (fader, mute, compressor, phantom, aux…). |
| `describe_parameter` | Type, unit, range, step, enum options and text constraints for a path, plus its current value (real and normalized). Says whether an enum is **literal** (see below). For a group path, lists its children. |
| `get_parameters` | Read any paths; supports globs (`ch.*.mix.lvl`). Max 500 values. |
| `watch_parameters` | Subscribe for up to 60 s and report every change, e.g. to see what's being moved on the desk. |
| ✎ `set_parameters` | Set any parameters by path (EQ, dynamics, gate, preamp, phantom, FX, routing, names, colours…), optionally as a fade. Enum options can be given by name (`"Red"`, `"Lo-Cut"`) or id; literal enums take the number shown (`4` or `"4:1"` for a 4:1 ratio); booleans accept `on`/`off`. |

### Meters

| Tool | What it does |
|---|---|
| `get_meters` | Sample levels for up to 10 s: peak/average dB per channel (L/R for stereo), optional gate/compressor gain reduction, `active_only` filter. |
| `get_rta` | Sample the real-time analyser: per-band frequency and peak/average dB. |

### Scenes, snapshots and presets

The desk's own scenes are recalled with `recall_scene`. **Snapshots** are this server's own save points. Each one is the complete mixer state, captured by Mixing Station as an "MS Scene" and saved to disk. A snapshot can be restored in full, or just for some channels and sections.

| Tool | What it does |
|---|---|
| `list_scenes` | The desk's stored scenes and the current one. |
| ✎ `recall_scene` | Recall a desk scene by number or name, after taking a safety snapshot. Waits for the recall to finish. |
| `list_snapshots` | Saved snapshots (newest first) and the channel and global section names this mixer offers. |
| ✎ `snapshot_mixer` | Save the whole current mixer state under a name. Doesn't change the mixer. |
| ✎ `restore_snapshot` | Restore a snapshot: everything, or only some `channels`, `channel_sections` (e.g. `EQ`, `Dyn`, `Main`) and/or `global_sections` (e.g. `FX`, `Output routing`). Takes a safety snapshot first, checks the result and fixes what Mixing Station missed (see [Safety](#safety)). |
| ✎ `delete_snapshot` | Delete a saved snapshot. |
| ✎ `copy_channel_settings` | Copy chosen sections (`EQ`, `Dyn`, `Gate`, `Sends`…) of one channel onto other channels, after a safety snapshot. Sections are required; take care with `Headamp` (gain and phantom power) and `Name`. |

On the SQ-6 the channel sections are Routing, Insert (FX), Insert Routing, Headamp, Config, Delay, Name, Gate, EQ, Dyn, Sends and Main. The global sections are All Headamps, Input routing, Output routing, FX, Misc and Mixer Setup.

### IDCAs

IDCAs are Mixing Station's own DCAs, held in the app rather than on the desk. Moving an IDCA's level moves all its members by the same amount, keeping their balance.

| Tool | What it does |
|---|---|
| `list_idcas` | Number, name, level, on-state and members of each IDCA. |
| ✎ `create_idca` | Create one from a list of channels, optionally named. |
| ✎ `update_idca` | Change members, name, level (`db`/`delta_db`, optional `fade_ms`) or on-state. |
| ✎ `delete_idca` | Delete one; its members stay where they are. |
| ✎ `reorder_idcas` | Put IDCAs in a new order. |

### Mixer connection and app

| Tool | What it does |
|---|---|
| `list_mixer_models` | Mixer families and models Mixing Station supports. |
| ✎ `find_mixers` | Search the network for desks of one family (IP, name, model, firmware). Mixing Station can only search when not connected. With `disconnect_current: true` it disconnects first, after a safety snapshot. The search is ended afterwards. |
| ✎ `connect_mixer` | Connect to a desk by family and IP and wait until its data is available. Needs `disconnect_current: true` if Mixing Station is already connected. |
| ✎ `start_offline_mode` | Start offline/demo mode for a model, e.g. to prepare a show. It starts from the model's default state; use `restore_snapshot` to bring back a setup. |
| ✎ `disconnect_mixer` | Disconnect after a safety snapshot. A real desk keeps running; an offline mixer's state is discarded. |
| `list_network_interfaces` | Network interfaces Mixing Station can use, and which one is primary. |
| ✎ `set_primary_network_interface` | Choose the interface for mixer search and connections, e.g. the Ethernet port on the mixer network. |
| `get_selected_channel` / ✎ `select_channel` | Read or change the channel selected in Mixing Station's user interface. |
| ✎ `save_app_settings` | Make Mixing Station save its app settings (IDCAs, RF devices, network choice…). |
| ✎ `mixer_login` | Log in to the desk itself, for desks with user accounts. This is separate from `MS_PASSWORD`. |

### Wireless (RF)

These tools are for networked wireless receivers (Shure, Sennheiser, …) that Mixing Station monitors alongside the mixer.

| Tool | What it does |
|---|---|
| `list_rf_devices` | Configured receivers and the receiver types (connectors) Mixing Station supports. |
| `get_rf_meters` | Sample each receiver channel: audio peak (dBFS), RF signal min/avg (dBm), antenna status. |
| ✎ `find_rf_devices` | Search the network for receivers of one type. |
| ✎ `add_rf_device` / ✎ `remove_rf_device` | Add a receiver by hostname/IP, or remove one. |

Every write returns the **previous** and **applied** values, so any change can be undone. For enums it also returns the name of the option applied. The mixer may round values to its own resolution (e.g. -5 dB is applied as -5.04 dB on the SQ).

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

- **Validate, then write.**
  - Every value is checked first against the parameter's definition: type, range, enum options, and text constraints such as the SQ's 6-character ASCII names. If any check in a batch fails, nothing is written.
  - If the mixer itself rejects a write partway through a batch, the error lists exactly what had already been applied.
  - After an enum write, the stored option is read back and any mismatch is flagged.
- **Literal enums are handled.** Some parameters are defined as enums but store the number the option shows. On the SQ the compressor ratio option "3:1" has id 20, but the stored value is 3, so writing the id would give 20:1. The server detects these and writes the number. It recognises them because most option names are numbers and Mixing Station sends the value with a decimal point (`3.0`).
- **Running fades are protected.** Mixing Station can't interrupt a fade: any later write to the same parameter, instant or faded, is overridden as the fade carries on to its target. So while a fade the server started is running, other writes to that parameter are refused with the time remaining. **Mutes are separate parameters and always work instantly.** Fades started by other clients (another Mixing Station or the desk itself) aren't tracked.
- **Safety snapshots.** Before a scene recall, snapshot restore, channel copy or disconnect, the server saves a snapshot and returns its id, so `restore_snapshot` can undo the change. If the safety snapshot fails, the operation doesn't go ahead.
- **Verified restores.** Mixing Station's scene apply doesn't restore everything. On the SQ it leaves insert on-switches off and can put EQ bands into different slots. After a restore, the server reads the state back, compares it with the snapshot (for the channels and sections restored) and writes the remaining differences directly. Anything it still couldn't restore is listed. Snapshot values outside a parameter's range count as matching, because the mixer stores them as the nearest limit.
- **Mixer switching needs an explicit flag.** Connect, offline mode and search refuse to replace a connected mixer unless `disconnect_current: true` is passed. A snapshot from one mixer model won't be restored onto another.
- **Writes are refused unless Mixing Station reports `connected`.**
- **Read-only by default.** Unless `MS_READONLY=0` is set, every tool that changes anything is removed, so a freshly installed or misconfigured server can't touch the desk.
- **`MS_MAX_DELTA_DB`** limits how far a single write can move a level.
- Scene recalls, restores, channel copies and connection changes are marked *destructive* in their MCP annotations, so clients that support confirmation will ask first.
- Every write is logged to stderr: `set ch.0.mix.lvl = -10 (val, fade 2000 ms, was -90)`.

## Using it on an isolated mixer network

The model needs the internet; the mixer network usually has none. Only the link from the MCP client to Claude needs internet. This server only talks to Mixing Station, normally on `localhost`.

**Recommended: a dual-homed Mac.**
- Connect Ethernet to the mixer network with a static IP on the desk's subnet and **no router/gateway**.
- Use Wi-Fi or a phone hotspot for the internet.
- macOS sends mixer traffic over Ethernet and everything else over Wi-Fi. Nothing is routed between the two networks.
- If Mixing Station searches on the wrong network, use `list_network_interfaces` and `set_primary_network_interface` to point it at the Ethernet port.

If Mixing Station runs on a separate show machine, point `MS_URL` at it. That machine has to be reachable from the one running Claude.

If the internet drops, the AI stops responding. Mixing Station and the desk carry on unaffected. The server needs no internet access itself.

## How it works

- `src/client.ts`: HTTP client for the REST API, including token auth.
- `src/socket.ts`: WebSocket client for subscriptions, metering and events. It opens lazily, reconnects on demand and logs in per connection. Each tool call subscribes, collects, then unsubscribes; overlapping subscriptions are reference-counted.
- `src/paths.ts`: flattens and searches the parameter tree (about 19,000 paths on an SQ-6).
- `src/channels.ts`: channel layout and name resolution.
- `src/mixer.ts`: shared state and caches, and the single write path that applies validation, literal-enum handling, fade tracking and safety settings.
  - Caches are cleared when Mixing Station switches mixer or model, or pushes `/console/onConfigChanged`.
  - The layout is also refreshed every 30 s, and channel names at most every 10 s.
- `src/snapshots.ts`: snapshot storage on disk.
- `src/verify.ts`: checks a restore and fixes up what the scene apply missed.
- `src/tools/`: the MCP tools (`core`, `snapshots`, `idca`, `app`, `rf`) and the instructions given to the model (`index.ts`).

### API notes

The authoritative reference is the OpenAPI spec Mixing Station serves at **`http://<host>:<port>/openapi.json`**. The public docs and the bundled web explorer cover only part of it. Everything below was verified against Mixing Station 3.3.0 on an SQ-6 (offline mode).

| Endpoint | Notes |
|---|---|
| `GET /app/state` | `{msg, progress, state, topState}`. `topState`: `idle`, `connecting` (incl. `state: searching`), `connected`, `reconnecting`. |
| `GET /app/mixers/current` | Current mixer/model. **Empty body** when nothing is connected. |
| `GET /app/mixers/available` | Mixer families: `consoleId`, `modelEnums [{name, id}]`, `canSearch`. |
| `POST /app/mixers/search {consoleId}`, `GET …/searchResults` | Only allowed when idle (400 "App state is not idle, please disconnect first"). The app stays `connecting/searching` until `POST /app/mixers/disconnect`. Results: `{ip, name, model, modelId, version}`. |
| `POST /app/mixers/connect {consoleId, ip}`, `…/offline {consoleId, modelId}`, `…/disconnect` | `connected` is reported slightly before console data is readable (data calls return 404 "Console not available…" until then). Restarting offline mode resets the offline mixer to defaults. |
| `GET /app/network/interfaces`, `POST …/primary {name}` | Network interfaces; override the primary one. |
| `GET /app/ui/selectedChannel`, `GET …/selectedChannel/{nameOrIndex}` | Read the UI selection; the second form **changes** it (index = global channel index). |
| `POST /app/save` | Save app settings. |
| `GET /app/presets/scopes` | Channel and global scope names with bit positions, for masks. |
| `POST /app/presets/scenes/create` | Returns the whole state as an MS Scene `{data, globalScope, channelScopes}` (~0.3–0.5 MB); stores nothing in the app. |
| `POST /app/presets/scenes/apply` | Body `{data, globalScope: mask, channelScopes: [{src, dest, scope: mask}]}` with channel addresses `{type, offset}` (channel type id, zero-based within the type). Insert on-switches (`ch.N.insX.0.on`) aren't restored, and EQ bands can change slots. |
| `POST /app/presets/channel/create {src, scope}`, `…/channel/apply {data, scope, channel}` | Copy one channel's sections onto another. |
| `GET /app/presets/state`, `…/lastError` | Recall progress (`{progress, state: "idle"}`) and errors from the last recall. |
| `GET/POST /app/idcas`, `POST …/{index}`, `…/{index}/delete`, `…/rearrange {newIndices}` | IDCAs `{index, members: [{type, offset}]}`. Create returns an index one higher than the list shows, so re-read the list. `newIndices` lists current indexes in the new order. IDCAs appear as `idca.N.cfg.name`, `idca.N.levelData.<mix target id>.lvl/.on` (`-1` = main). |
| `GET /console/information` | Channel types with `offset`/`count`/`stereo`, colours, `rtaFrequencies`, `dbfsOffset`. |
| `GET /console/mixTargets` | Send destinations; `id` is the send slot used in `ch.N.mix.sends.<id>`. |
| `GET /console/data/paths[/{path}]` | Parameter tree (or a subtree), as nodes `{name, val: [leaf names], child: {…}}`. |
| `GET /console/data/categories` | Category tree (Gain, Config, EQ, Compressor, Sends…) with descriptions. Not linked to paths. |
| `GET /console/data/definitions2/{path}` | `{value: {type, title, unit, min, max, delta, enums, constraints}}`; `{node: {}}` for a group. (`/definitions/{path}` is the older form.) |
| `GET /console/data/get/{path}/{val\|norm}` | `{format, value}`; 404 `{errorMsg}` for unknown paths. |
| `POST /console/data/set/{path}/{val\|norm}` | Body `{format, value, fade?}`; returns the applied (rounded) value. `fade` is in milliseconds; a running fade can't be interrupted. Enums need the numeric id (or, for literal enums, the number). |
| `GET /convert/{path}/vton/{v}`, `…/ntov/{v}` | Convert between real units and 0–1. |
| `POST /auth/login {user, password}` | Returns `{token, roles, publicMixes}`; send `Authorization: Bearer <token>`. On a WebSocket, sending it authenticates that connection. `GET /auth/info` returns roles for the current token. |
| `GET /console/auth/info`, `POST /console/auth/login` | Desk-level users and login (`{success}`). |
| `GET /rf/connectors`, `/rf/devices`, `POST /rf/devices/add {hostname, searchId?, connectorId}`, `/rf/devices/remove/{uid}`, `/rf/search/start {connectorId}`, `/rf/search/results`, `/rf/search/stop` | Wireless receivers. Meter type 11, index `(deviceId << 8) \| channel`: `[audio dBFS, RF dBm, antenna flags (2 bits per antenna: 0 unused, 1 in use, 2 interference)]`. |
| WebSocket `ws://host:port/` | Envelope `{path, method, body}`. `POST /console/data/subscribe {path, format}` sends current values, then changes, at `/console/data/get/<path>`. `POST /console/metering2/subscribe {id, interval, binary, params: [{type, index}]}` sends frames to `/console/metering2/<id>` as `{v: [[…]]}`; re-subscribing with empty `params` stops it. `/console/onConfigChanged` is pushed when the console configuration changes. |

Other details:
- Paths must be URL-encoded (`headamp.0.+48v`).
- Unknown HTTP routes return the web UI as `200 text/html`, so the client checks the content type.
- Mute is the channel's `mix.on` switch (`false` = muted).
- Desk scenes are `show.items.<i>.name`. Writing `show.load = i` recalls scene `i`, and `show.current`/`show.currentIdx` then follow.
- No path stores (saves) a *desk* scene: `show` has only `current`, `selected`, `selectedIdx`, `currentIdx`, `load` and `items.<i>.name`. Desk scenes have to be stored in the app or on the desk; this server's snapshots (MS Scenes on disk) are the alternative.
- On the SQ, channel, DCA and mute-group names have a maximum length of 6. Their definition only says "ASCII text", but the app rejects `` " / ; < = > @ ^ ` { | } ~ `` (HTTP error "Invalid text … Must match constraints"); letters, digits, space and other printable ASCII are accepted. The character set was probed on an input channel's name only.
- **Literal enums.**
  - On the SQ, `ch.N.dyn.ratio` and `ch.N.rawDyn.cRatio` are defined as enums (ids 0–40, named "1:1" … "Inf."). The app reads and writes the literal ratio instead (`4` = 4:1), snapping it to a supported step, and serializes it as a decimal (`3.0`). "Inf." is stored as `1000`.
  - Normalized values follow the option position: position ÷ (number of options − 1).
  - `ch.N.rawDyn.lRatio` (options "All", "4", "8", "12", "20") is a normal id-based enum; an invalid id is stored as 0.
- Output patching is `routing.out.<block>.<slot>`, an enum of sources.
  - Sources include "Direct out - IP Ch 1", "Mix out - …", "FX Rtn - …", "Monitor - …" and "Ins - …". Most blocks also offer "Local", "SLink", "USB" and "IO Port" sockets.
  - The API doesn't name the blocks. On the SQ‑6 they have 18, 128, 40, 32 and 128 slots. Block 2 (40 slots, no socket sources) is the ME port, which carries 40 channels; patches written there showed up as ME outputs in Mixing Station's patch view.
  - Values are real enum ids: writing `routing.out.2.0 = 1` reads back `1` ("Direct out - IP Ch 1"), and norm reads back as id/160 for this 161‑option list.
  - Some option names repeat (e.g. "Direct out - IP Ch 45"/"47", "FX Rtn - FxRet 1"). `set_parameters` refuses an ambiguous name and asks for the id.
  - On the demo mixer every slot starts at 0 ("None").
- A channel's direct out has its own level, `ch.N.cfg.dOut` (−90 to +10 dB, −90 = off; −90 on the demo). The tap point and follow options are global: `dirOut.srcSel` (Post Preamp … Post Delay), and the booleans `dirOut.ff`, `fm`, `fmg`, `fdf`, `fdm`. A source patched as a direct out is silent while its `dOut` is −90.
- Meter `index` is the global channel index. Type `1` adds `[gateIn, gateGR, compIn, compGR]` after the level values. RTA is type `10`, index `0`.

### Not used

- **OSC:** HTTP and WebSocket cover everything it offers.
- **Legacy metering** (`/console/metering/subscribe|unsubscribe` with `channelIndices`): superseded by `metering2`.
- **`/development/crashTest`:** a developer endpoint that crashes the app.
- **`/info`:** the list of supported firmware versions per model. Not exposed as a tool.

## Development

```sh
npm run build        # compile to dist/
npm run dev          # compile in watch mode
npm test             # unit tests + tool tests against an in-process fake Mixing Station
npm run test:live    # integration test against a real Mixing Station at MS_URL (default localhost:8080)
```

The fake Mixing Station (`test/fake-mixing-station.ts`) imitates the real app's quirks listed above (literal enums, unstoppable fades, scene apply skipping inserts, an empty current-mixer response when idle, searching only when idle, bearer-token auth), so tests catch regressions in how the server handles them.

`npm run test:live` **writes to the mixer**:
- Input 1's fader, mute, colour and compressor ratio
- Input 2's fader (a fade)
- one send
- a temporary IDCA

It restores the original values afterwards and never disconnects or switches mixers. Use the demo mixer, never a live show.

To try the server interactively: `npx @modelcontextprotocol/inspector node dist/index.js`.

## Limitations / unverified

- **Password-protected writes:** login follows the OpenAPI spec (token in `Authorization: Bearer …`) and is covered by tests against the fake server. It hasn't been tried against a Mixing Station with a password set.
- **Meter scale:** levels are reported exactly as Mixing Station gives them (dB). `get_meters` also returns the console's `dbfsOffset` (18 on the SQ). How meter values relate to dBFS, and the gate/compressor gain-reduction values, still need checking on a desk with real signal; the demo mixer shows only silence.
- **Real desks and RF hardware:** connecting to a real desk, mixer search results, and RF devices and meters haven't been tried with hardware. Behaviour follows the API spec and the fake server. In particular, the RF meter index assumes the device `uid` is the device id in `(deviceId << 8) | channel`.
- **Snapshot verification** maps MS Scene data to data paths by key name. Anything it can't map is listed as unrestored rather than fixed. It has been checked on the SQ only.
- **Fade tracking** covers only fades this server started (per server process).
- **Some SQ mixes have no send slot:** the SQ-6 has 12 mixes but only 8 appear as send destinations in `/console/mixTargets` on the demo, probably because of the stereo/mono bus configuration. Sends follow whatever Mixing Station reports.
- **Literal-enum detection** relies on most option names being numbers and the value being sent as a decimal. It was checked on all 23 enum templates of the SQ-6; other mixers may have cases it doesn't recognise. `describe_parameter` shows which kind was detected.
- **Desk scenes** can be listed and recalled but not stored; use snapshots instead.

## Changelog

Newest first. Each entry gives the Mixing Station API version it targets.

### 0.3.0 (2026-12-14) — API 1.2
- Changed: **read-only is now the default.** Set `MS_READONLY=0` to allow changes; existing setups that relied on the old default must add it. Unrecognised `MS_READONLY` values are now an error, and `get_status` explains how to enable changes when read-only.

### 0.2.0 (2026-12-13) — API 1.2
- Covers the full Mixing Station API.
- Added: snapshots (save, full or partial restore with verification, delete), automatic safety snapshots, channel settings copy, IDCAs, mixer search/connect/offline/disconnect, network interface choice, UI channel selection, app settings save, desk user login, RF receivers and meters, fades (`fade_ms`), parameter category hints.
- Fixed: literal enums such as the SQ compressor ratio ("3:1" used to write 20:1); auth now uses a bearer token; `MS_MAX_DELTA_DB` also checks 0–1 writes; overlapping watches no longer cancel each other; caches refresh on config-change events; no crash when nothing is connected.
- Changed: writes to a parameter that is still fading are refused.

### 0.1.0 (2026-12-13) — API 1.2
- First version: status, channels, parameter search/get/set/watch, meters, RTA, scenes, faders, mutes and sends; read-only mode and dB-change limit; fake-server and live tests.
