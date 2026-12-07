# AnyaWave Test Bot 🎧

A Discord music bot written in TypeScript, made to **test every feature of [AnyaWave](https://github.com/catlookkas24-beluga/anyawave-native)** (the Lavalink v4 compatible audio server). It talks to AnyaWave directly (REST + WebSocket, no Lavalink library in between), so every AnyaWave extra is reachable.

บอทเพลง Discord เขียนด้วย TypeScript สำหรับ **ทดสอบทุกระบบของ AnyaWave** เชื่อมต่อ AnyaWave ตรง ๆ (REST + WebSocket) ไม่ผ่านไลบรารี Lavalink จึงเข้าถึงส่วนเสริมของ AnyaWave ได้ครบ

## What it covers / รองรับอะไรบ้าง

| AnyaWave feature | In the bot |
|---|---|
| Links: **Spotify, Apple Music, Deezer, Tidal**, YouTube, SoundCloud (tracks, albums, playlists) | `/play <link>` |
| Text search: SoundCloud `scsearch`, YouTube `ytsearch`, Apple Music `amsearch`, Deezer `dzsearch`, Tidal `tidalsearch` | `/play`, `/search` with the `source` option |
| Gapless hand-over (`nextTrack`) | automatic: the next song is always queued on the server |
| Crossfade (`crossfade`: smart / fixed) | `/crossfade`, also used by `/skip` |
| Filters: 16 presets, equalizer, parametric EQ, timescale, tremolo, vibrato, 8D rotation, karaoke, low pass, reverb, echo, stereo, compressor, limiter, preamp, raw JSON | `/filters ...` |
| Hi-fi output (`/hifi/stream`, FLAC / ALAC / WAV) | `/hifi tiers`, `/hifi link` (owner only) |
| Stats with stutter counter (`frameStats.deficit`) | `/node stats` |
| Decode speed test (`/debug/probe`), SoundCloud diagnostics (`/debug/sc`) | `/node probe`, `/node sc` (owner only) |
| Server info, plugins, filter schema | `/node info`, `/node filters` |
| Server restart / sleeping Render instance | the bot reconnects and **continues the song where it stopped** |
| Voice websocket closed (`WebSocketClosedEvent`) | rejoins the voice channel by itself |

Player commands: `/play /search /nowplaying /pause /resume /skip /previous /skipto /stop /leave /queue /seek /volume /loop /shuffle /remove /clear`. The Now Playing message has buttons (previous, pause, skip, loop, shuffle, stop).

## 1. Create the Discord bot

1. https://discord.com/developers/applications → **New Application** → **Bot** → copy the **token**.
2. No privileged intents are needed (leave them all off).
3. Invite it (replace `YOUR_CLIENT_ID`):

```
https://discord.com/oauth2/authorize?client_id=YOUR_CLIENT_ID&permissions=3165184&scope=bot%20applications.commands
```

## 2. Settings

Copy `.env.example` to `.env` (or set the same names in your host's environment variables):

| Name | Needed | Meaning |
|---|---|---|
| `DISCORD_TOKEN` | yes | bot token |
| `DISCORD_CLIENT_ID` | yes | application id |
| `ANYAWAVE_URL` | yes | e.g. `https://your-anyawave.onrender.com` |
| `ANYAWAVE_PASSWORD` | yes | the same password as `AW_PASSWORD` on AnyaWave (**not** the Argon2 hash) |
| `DISCORD_GUILD_ID` | no | your test server: slash commands appear instantly |
| `OWNER_IDS` | no | Discord user ids allowed to use `/node probe`, `/node sc`, `/hifi link` |
| `DEFAULT_SOURCE` | no | `scsearch` (default), `ytsearch`, `amsearch`, `dzsearch`, `tidalsearch` |
| `DEFAULT_CROSSFADE_MS` | no | crossfade for new players, 0 = off |
| `IDLE_LEAVE_SECONDS` / `ALONE_LEAVE_SECONDS` | no | auto-leave timers |

## 3. Run it

Needs Node.js 20 or newer.

```bash
npm install
npm run build
npm start          # or: npm run dev
```

**On Render:** New → Web Service → this repo → Build Command `npm install && npm run build` → Start Command `npm start` → add the environment variables. The bot opens a tiny `/health` page on `PORT`, so Render health checks and UptimeRobot work.

## 4. Test plan for AnyaWave

1. `/play` with a link from each service: Spotify track / album / playlist, Apple Music, Deezer, Tidal, YouTube. The footer shows `Source → audio from ...` (which service the sound really came from).
2. Add 3 songs, then `/crossfade duration:4000`: songs should flow into each other without a gap; `/skip` should fade quickly.
3. `/filters preset name:nightcore`, `/filters timescale speed:0.85 pitch:0.85`, `/filters reverb wet:0.3`, `/filters clear`.
4. `/node stats`: **Underruns** should stay near 0%. If the sound stutters, run `/node probe` (owner): `realtime_factor` below about 1.3 means the server is too slow for that stream.
5. Restart or redeploy AnyaWave while a song plays: the bot should say it came back and continue.
6. `/loop mode:track`, `/loop mode:queue`, `/previous`, `/seek time:1:30`, `/volume level:150`.

## Notes

- Tidal links and `tidalsearch` need `AW_TIDAL_CLIENT_ID` and `AW_TIDAL_CLIENT_SECRET` on the AnyaWave server.
- Spotify has no text search on AnyaWave: paste a Spotify link.
- `/hifi link` makes a URL that contains the AnyaWave password. It is sent privately to owners only; never post it.
- Audio of Spotify / Apple Music / Deezer / Tidal / YouTube tracks is matched on SoundCloud (then Audius) by AnyaWave. A song that does not exist there fails with "no playable SoundCloud match".
- Voice: the bot joins with raw gateway opcode 4 and forwards `VOICE_STATE_UPDATE` / `VOICE_SERVER_UPDATE` to AnyaWave (with `channelId`, which AnyaWave needs for DAVE).
