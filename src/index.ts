import http from 'node:http';
import { ActivityType, Client, Events, GatewayIntentBits, REST, Routes } from 'discord.js';
import { commandData, controlRows, Ctx, handleAutocomplete, handleCommand, handleComponent, nowPlayingEmbed } from './commands';
import { config } from './config';
import { AnyaWaveNode, NodeEvent, PlayerUpdateMsg } from './node';
import { GuildPlayer, PlayerHost } from './player';
import { errMsg } from './util';

const log = (msg: string): void => console.log(`[${new Date().toISOString()}] ${msg}`);

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });
const players = new Map<string, GuildPlayer>();

let node: AnyaWaveNode | null = null;
let ctx: Ctx | null = null;

// ------------------------------------------------------------------ tiny /health page (Render, UptimeRobot)
http
  .createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`ok\nnode: ${node?.connected ? 'connected' : 'not connected'}\nplayers: ${players.size}\n`);
  })
  .listen(config.port, () => log(`health page on port ${config.port}`));

// ------------------------------------------------------------------ Discord helpers
interface Sendable {
  send?: (options: unknown) => Promise<unknown>;
}

async function sendTo(channelId: string | null, options: unknown): Promise<void> {
  if (!channelId) return;
  try {
    const ch = await client.channels.fetch(channelId);
    if (ch && ch.isTextBased()) await (ch as unknown as Sendable).send?.(options);
  } catch (e) {
    log(`could not send to channel ${channelId}: ${errMsg(e)}`);
  }
}

function buildHost(n: AnyaWaveNode): PlayerHost {
  return {
    node: n,
    sendVoiceState(guildId, channelId) {
      const guild = client.guilds.cache.get(guildId);
      if (!guild) return;
      // raw gateway opcode 4 (voice state update): this is how a bot joins or leaves a voice channel
      (guild.shard as unknown as { send(payload: unknown): void }).send({
        op: 4,
        d: { guild_id: guildId, channel_id: channelId, self_mute: false, self_deaf: true },
      });
    },
    say(channelId, text) {
      void sendTo(channelId, { content: text, allowedMentions: { parse: [] } });
    },
    announce(p) {
      void sendTo(p.textChannelId, { embeds: [nowPlayingEmbed(p)], components: controlRows(p), allowedMentions: { parse: [] } });
    },
    removePlayer(guildId) {
      players.delete(guildId);
    },
    log,
  };
}

// ------------------------------------------------------------------ voice events straight from the Discord gateway
interface RawPacket {
  t?: string;
  d?: { guild_id?: string; user_id?: string; channel_id?: string | null; session_id?: string; token?: string; endpoint?: string | null };
}

(client as unknown as { on(event: string, fn: (p: RawPacket) => void): void }).on('raw', (packet) => {
  const d = packet.d;
  if (!d?.guild_id) return;
  if (packet.t === 'VOICE_STATE_UPDATE' && d.user_id === client.user?.id) {
    players.get(d.guild_id)?.handleVoiceState({ channel_id: d.channel_id ?? null, session_id: d.session_id ?? '' });
  } else if (packet.t === 'VOICE_SERVER_UPDATE' && d.token) {
    players.get(d.guild_id)?.handleVoiceServer({ token: d.token, endpoint: d.endpoint ?? null });
  }
});

client.on(Events.VoiceStateUpdate, (_old, now) => {
  const p = players.get(now.guild.id);
  if (!p?.voiceChannelId) return;
  const ch = now.guild.channels.cache.get(p.voiceChannelId);
  if (!ch || !ch.isVoiceBased()) return;
  const humans = ch.members.filter((m: { user: { bot: boolean } }) => !m.user.bot).size;
  p.setAlone(humans === 0);
});

// ------------------------------------------------------------------ start up
client.once(Events.ClientReady, async (c) => {
  log(`logged in as ${c.user.tag}`);
  c.user.setPresence({ activities: [{ name: '/play • AnyaWave test bot', type: ActivityType.Listening }] });

  const n = new AnyaWaveNode(config.nodeUrl, config.nodePassword, c.user.id);
  node = n;
  const host = buildHost(n);

  n.on('ready', () => {
    log('AnyaWave: session ready');
    for (const p of players.values()) void p.resync();
  });
  n.on('disconnected', (code: number, reason: string) => {
    log(`AnyaWave: connection lost (code ${code} ${reason}). Reconnecting automatically; playback resumes when it is back.`);
    for (const p of players.values()) p.markNodeDown();
  });
  n.on('warn', (m: string) => log(`AnyaWave: ${m}`));
  n.on('playerUpdate', (m: PlayerUpdateMsg) => players.get(m.guildId)?.onPlayerUpdate(m.state));
  n.on('event', (ev: NodeEvent) => players.get(ev.guildId)?.onNodeEvent(ev));
  n.connect();

  ctx = {
    client,
    node: n,
    getPlayer: (guildId) => players.get(guildId),
    ensurePlayer: (guildId, textChannelId) => {
      let p = players.get(guildId);
      if (!p) {
        p = new GuildPlayer(guildId, host);
        players.set(guildId, p);
      }
      if (textChannelId) p.textChannelId = textChannelId;
      return p;
    },
  };

  if (config.registerCommands) {
    try {
      const rest = new REST({ version: '10' }).setToken(config.token);
      const route = config.guildId
        ? Routes.applicationGuildCommands(config.clientId, config.guildId)
        : Routes.applicationCommands(config.clientId);
      await rest.put(route, { body: commandData.map((cmd) => cmd.toJSON()) });
      log(`registered ${commandData.length} slash commands ${config.guildId ? `in server ${config.guildId}` : 'globally'}`);
    } catch (e) {
      log(`could not register slash commands: ${errMsg(e)}`);
    }
  }
});

client.on(Events.InteractionCreate, async (i) => {
  if (!ctx) return;
  try {
    if (i.isChatInputCommand()) await handleCommand(ctx, i);
    else if (i.isButton() || i.isStringSelectMenu()) await handleComponent(ctx, i);
    else if (i.isAutocomplete()) await handleAutocomplete(i).catch(() => undefined);
  } catch (e) {
    log(`interaction error: ${errMsg(e)}`);
    if (i.isRepliable()) {
      const msg = { content: `❌ ${errMsg(e)}`.slice(0, 1900), flags: 64 };
      try {
        if (i.deferred || i.replied) await i.followUp(msg);
        else await i.reply(msg);
      } catch {
        /* the interaction expired: nothing more to do */
      }
    }
  }
});

client.on(Events.Error, (e) => log(`discord client error: ${errMsg(e)}`));
process.on('unhandledRejection', (e) => log(`unhandled rejection: ${errMsg(e)}`));
process.on('uncaughtException', (e) => log(`uncaught exception: ${errMsg(e)}`));

// Render stops the old instance with SIGTERM on every deploy: leave voice channels cleanly
let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log('shutting down: leaving voice channels');
  await Promise.race([
    Promise.all([...players.values()].map((p) => p.destroy(true).catch(() => undefined))),
    new Promise((r) => setTimeout(r, 4000)),
  ]);
  node?.close();
  await client.destroy();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());

void client.login(config.token);
