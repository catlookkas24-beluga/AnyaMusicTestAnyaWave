import {
  ActionRowBuilder,
  AutocompleteInteraction,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChatInputCommandInteraction,
  Client,
  EmbedBuilder,
  GuildMember,
  MessageFlags,
  SlashCommandBuilder,
  SlashCommandSubcommandBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuInteraction,
} from 'discord.js';
import { config, SOURCES, SourcePrefix } from './config';
import type { AnyaWaveNode, Track } from './node';
import { GuildPlayer, LoopMode, makeEntry } from './player';
import { buildRadioIdentifier, CODECS, countryChoices, LANGUAGES, listChoices, TAGS } from './radio';
import { antutuCommand, awCommand } from './antutu';
import { errMsg, fmtDuration, fmtTime, mdLabel, parseTime, playUrlOf, progressBar, trackLine, trackLink, truncate } from './util';

const PURPLE = 0x7c3aed;
const EPHEMERAL = MessageFlags.Ephemeral;

export interface Ctx {
  client: Client;
  node: AnyaWaveNode;
  getPlayer(guildId: string): GuildPlayer | undefined;
  ensurePlayer(guildId: string, textChannelId: string): GuildPlayer;
}

// ------------------------------------------------------------------ command definitions
const sourceChoices = (Object.entries(SOURCES) as [SourcePrefix, string][]).map(([value, name]) => ({ name, value }));

const PRESETS = [
  'flat', 'bassboost', 'bassboost_extreme', 'treble', 'vocal', 'loudness', 'clarity', 'warm',
  'telephone', 'nightcore', 'slowed', 'vaporwave', 'chipmunk', 'deep', '8d', 'karaoke',
];

/** the filters shared by /radio play and /radio search */
function radioFilters(s: SlashCommandSubcommandBuilder): SlashCommandSubcommandBuilder {
  return s
    .addStringOption((o) => o.setName('query').setDescription('Station name (the words are matched against the name)'))
    .addStringOption((o) => o.setName('country').setDescription('Country: start typing (Thailand, ไทย, TH ...)').setAutocomplete(true))
    .addStringOption((o) => o.setName('tag').setDescription('Genre or tag: jazz, news, pop ...').setAutocomplete(true))
    .addStringOption((o) => o.setName('language').setDescription('Language: thai, english ...').setAutocomplete(true))
    .addStringOption((o) => o.setName('codec').setDescription('Audio format').addChoices(...CODECS.map((c) => ({ name: c, value: c }))))
    .addIntegerOption((o) => o.setName('min_bitrate').setDescription('Minimum bitrate in kbps').setMinValue(16).setMaxValue(320));
}

export const commandData = [
  new SlashCommandBuilder()
    .setName('play')
    .setDescription('Play a link (Spotify, Apple Music, Deezer, Tidal, YouTube, SoundCloud) or search text')
    .addStringOption((o) => o.setName('query').setDescription('Link or search text').setRequired(true))
    .addStringOption((o) => o.setName('source').setDescription('Where to search when it is not a link').addChoices(...sourceChoices))
    .addBooleanOption((o) => o.setName('next').setDescription('Put it at the front of the queue')),
  new SlashCommandBuilder()
    .setName('search')
    .setDescription('Search and pick a result')
    .addStringOption((o) => o.setName('query').setDescription('Search text').setRequired(true))
    .addStringOption((o) => o.setName('source').setDescription('Where to search').addChoices(...sourceChoices)),
  new SlashCommandBuilder().setName('nowplaying').setDescription('Show the current song'),
  new SlashCommandBuilder().setName('pause').setDescription('Pause'),
  new SlashCommandBuilder().setName('resume').setDescription('Resume'),
  new SlashCommandBuilder().setName('skip').setDescription('Skip to the next song'),
  new SlashCommandBuilder().setName('previous').setDescription('Go back to the previous song'),
  new SlashCommandBuilder().setName('stop').setDescription('Stop and clear the queue (stay in the channel)'),
  new SlashCommandBuilder().setName('leave').setDescription('Leave the voice channel'),
  new SlashCommandBuilder()
    .setName('queue')
    .setDescription('Show the queue')
    .addIntegerOption((o) => o.setName('page').setDescription('Page number').setMinValue(1)),
  new SlashCommandBuilder()
    .setName('seek')
    .setDescription('Jump to a time')
    .addStringOption((o) => o.setName('time').setDescription('1:23, 83, 1h2m3s').setRequired(true)),
  new SlashCommandBuilder()
    .setName('volume')
    .setDescription('Volume 0-1000 (100 = normal, above 100 boosts)')
    .addIntegerOption((o) => o.setName('level').setDescription('0-1000').setRequired(true).setMinValue(0).setMaxValue(1000)),
  new SlashCommandBuilder()
    .setName('loop')
    .setDescription('Loop mode')
    .addStringOption((o) =>
      o.setName('mode').setDescription('off, track or queue').setRequired(true)
        .addChoices({ name: 'off', value: 'off' }, { name: 'track', value: 'track' }, { name: 'queue', value: 'queue' })),
  new SlashCommandBuilder().setName('shuffle').setDescription('Shuffle the queue'),
  new SlashCommandBuilder()
    .setName('remove')
    .setDescription('Remove a song from the queue')
    .addIntegerOption((o) => o.setName('position').setDescription('Queue position').setRequired(true).setMinValue(1)),
  new SlashCommandBuilder()
    .setName('skipto')
    .setDescription('Jump to a song in the queue')
    .addIntegerOption((o) => o.setName('position').setDescription('Queue position').setRequired(true).setMinValue(1)),
  new SlashCommandBuilder().setName('clear').setDescription('Clear the queue (keeps the current song)'),
  new SlashCommandBuilder()
    .setName('crossfade')
    .setDescription('AnyaWave crossfade between songs')
    .addIntegerOption((o) => o.setName('duration').setDescription('Milliseconds, 0 = off, up to 12000').setMinValue(0).setMaxValue(12000))
    .addStringOption((o) =>
      o.setName('mode').setDescription('smart (default) or fixed')
        .addChoices({ name: 'smart', value: 'smart' }, { name: 'fixed', value: 'fixed' })),
  new SlashCommandBuilder()
    .setName('filters')
    .setDescription('AnyaWave audio filters')
    .addSubcommand((s) => s.setName('preset').setDescription('One-click preset')
      .addStringOption((o) => o.setName('name').setDescription('Preset').setRequired(true).addChoices(...PRESETS.map((p) => ({ name: p, value: p })))))
    .addSubcommand((s) => s.setName('timescale').setDescription('Speed / pitch / rate')
      .addNumberOption((o) => o.setName('speed').setDescription('1 = normal, 0.1-8').setMinValue(0.1).setMaxValue(8))
      .addNumberOption((o) => o.setName('pitch').setDescription('1 = normal, 0.1-8').setMinValue(0.1).setMaxValue(8))
      .addNumberOption((o) => o.setName('rate').setDescription('1 = normal, 0.1-8').setMinValue(0.1).setMaxValue(8)))
    .addSubcommand((s) => s.setName('tremolo').setDescription('Tremolo')
      .addNumberOption((o) => o.setName('frequency').setDescription('Hz').setMinValue(0.1).setMaxValue(20))
      .addNumberOption((o) => o.setName('depth').setDescription('0-1').setMinValue(0).setMaxValue(1)))
    .addSubcommand((s) => s.setName('vibrato').setDescription('Vibrato')
      .addNumberOption((o) => o.setName('frequency').setDescription('Hz').setMinValue(0.1).setMaxValue(14))
      .addNumberOption((o) => o.setName('depth').setDescription('0-1').setMinValue(0).setMaxValue(1)))
    .addSubcommand((s) => s.setName('rotation').setDescription('8D rotation')
      .addNumberOption((o) => o.setName('hz').setDescription('Rotation speed, 0.2 is a good start').setRequired(true).setMinValue(0).setMaxValue(5)))
    .addSubcommand((s) => s.setName('karaoke').setDescription('Reduce vocals')
      .addNumberOption((o) => o.setName('level').setDescription('0-1').setMinValue(0).setMaxValue(1)))
    .addSubcommand((s) => s.setName('lowpass').setDescription('Low pass')
      .addNumberOption((o) => o.setName('smoothing').setDescription('Above 1').setRequired(true).setMinValue(1.01).setMaxValue(100)))
    .addSubcommand((s) => s.setName('equalizer').setDescription('15-band equalizer')
      .addStringOption((o) => o.setName('bands').setDescription('band:gain list, e.g. 0:0.25,1:0.2,2:-0.1 (band 0-14, gain -0.25 to 1)').setRequired(true)))
    .addSubcommand((s) => s.setName('parametric').setDescription('Parametric EQ')
      .addStringOption((o) => o.setName('bands').setDescription('type:freq:gain:q;... e.g. lowshelf:100:6:0.7;peaking:3000:2:1').setRequired(true)))
    .addSubcommand((s) => s.setName('reverb').setDescription('Reverb')
      .addNumberOption((o) => o.setName('room').setDescription('0-1').setMinValue(0).setMaxValue(1))
      .addNumberOption((o) => o.setName('damping').setDescription('0-1').setMinValue(0).setMaxValue(1))
      .addNumberOption((o) => o.setName('wet').setDescription('0-1').setMinValue(0).setMaxValue(1))
      .addNumberOption((o) => o.setName('dry').setDescription('0-1').setMinValue(0).setMaxValue(1)))
    .addSubcommand((s) => s.setName('echo').setDescription('Echo')
      .addNumberOption((o) => o.setName('delay').setDescription('Milliseconds, 1-2000').setMinValue(1).setMaxValue(2000))
      .addNumberOption((o) => o.setName('feedback').setDescription('0-0.95').setMinValue(0).setMaxValue(0.95))
      .addNumberOption((o) => o.setName('mix').setDescription('0-1').setMinValue(0).setMaxValue(1)))
    .addSubcommand((s) => s.setName('stereo').setDescription('Stereo width / balance')
      .addNumberOption((o) => o.setName('width').setDescription('1 = normal, 0-4').setMinValue(0).setMaxValue(4))
      .addNumberOption((o) => o.setName('balance').setDescription('-1 left, 1 right').setMinValue(-1).setMaxValue(1))
      .addBooleanOption((o) => o.setName('mono').setDescription('Mix to mono'))
      .addBooleanOption((o) => o.setName('swap').setDescription('Swap left and right')))
    .addSubcommand((s) => s.setName('compressor').setDescription('Compressor')
      .addNumberOption((o) => o.setName('threshold').setDescription('dB, e.g. -18'))
      .addNumberOption((o) => o.setName('ratio').setDescription('e.g. 4').setMinValue(1).setMaxValue(20))
      .addNumberOption((o) => o.setName('attack').setDescription('ms'))
      .addNumberOption((o) => o.setName('release').setDescription('ms'))
      .addNumberOption((o) => o.setName('makeup').setDescription('dB')))
    .addSubcommand((s) => s.setName('limiter').setDescription('Limiter')
      .addNumberOption((o) => o.setName('ceiling').setDescription('dB, 0 or below, e.g. -1'))
      .addBooleanOption((o) => o.setName('enabled').setDescription('Turn the limiter on or off')))
    .addSubcommand((s) => s.setName('preamp').setDescription('Pre-amplifier')
      .addNumberOption((o) => o.setName('db').setDescription('Gain in dB').setRequired(true).setMinValue(-24).setMaxValue(24)))
    .addSubcommand((s) => s.setName('raw').setDescription('Send any filters JSON (see /node filters)')
      .addStringOption((o) => o.setName('json').setDescription('{"timescale":{"speed":1.2}}').setRequired(true)))
    .addSubcommand((s) => s.setName('show').setDescription('Show the active filters'))
    .addSubcommand((s) => s.setName('clear').setDescription('Remove all filters')),
  new SlashCommandBuilder()
    .setName('node')
    .setDescription('AnyaWave server status and diagnostics')
    .addSubcommand((s) => s.setName('info').setDescription('Version, sources, plugins, features'))
    .addSubcommand((s) => s.setName('stats').setDescription('Players, memory, frames sent and stutter rate'))
    .addSubcommand((s) => s.setName('ping').setDescription('Latency to AnyaWave'))
    .addSubcommand((s) => s.setName('filters').setDescription('Filters and presets the server supports'))
    .addSubcommand((s) => s.setName('probe').setDescription('Owner: decode speed test of the current song')
      .addIntegerOption((o) => o.setName('seconds').setDescription('1-60').setMinValue(1).setMaxValue(60)))
    .addSubcommand((s) => s.setName('sc').setDescription('Owner: SoundCloud diagnostics for a link')
      .addStringOption((o) => o.setName('url').setDescription('SoundCloud link').setRequired(true))),
  new SlashCommandBuilder()
    .setName('hifi')
    .setDescription('AnyaWave hi-fi output')
    .addSubcommand((s) => s.setName('tiers').setDescription('Show the hi-fi tiers'))
    .addSubcommand((s) => s.setName('link').setDescription('Owner: private hi-fi stream link of the current song')
      .addStringOption((o) => o.setName('tier').setDescription('Quality tier')
        .addChoices({ name: 'efficient', value: 'efficient' }, { name: 'high', value: 'high' }, { name: 'lossless', value: 'lossless' }, { name: 'hires', value: 'hires' }))
      .addStringOption((o) => o.setName('format').setDescription('Container')
        .addChoices({ name: 'flac', value: 'flac' }, { name: 'alac', value: 'alac' }, { name: 'wav', value: 'wav' }))
      .addBooleanOption((o) => o.setName('with_filters').setDescription('Apply the active filters'))),
  new SlashCommandBuilder()
    .setName('radio')
    .setDescription('Live radio: 50,000+ stations from Radio Browser')
    .addSubcommand((s) => radioFilters(s.setName('play').setDescription('Tune in to the most popular matching station'))
      .addBooleanOption((o) => o.setName('queue').setDescription('Add to the end of the queue instead of playing now')))
    .addSubcommand((s) => radioFilters(s.setName('search').setDescription('Search stations and pick one'))),
  antutuCommand,
  new SlashCommandBuilder().setName('help').setDescription('What this test bot can do'),
];

// ------------------------------------------------------------------ small helpers
const isOwner = (id: string): boolean => config.owners.has(id);

function errorEmbed(text: string): EmbedBuilder {
  return new EmbedBuilder().setColor(0xef4444).setDescription(`❌ ${truncate(text, 3800)}`);
}

function infoEmbed(text: string): EmbedBuilder {
  return new EmbedBuilder().setColor(PURPLE).setDescription(truncate(text, 4000));
}

function codeBlock(obj: unknown, max = 1800): string {
  const s = typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2);
  return `\`\`\`json\n${truncate(s, max).replace(/```/g, "'''")}\n\`\`\``;
}

/** text -> AnyaWave identifier. Links and explicit prefixes go through untouched. */
export function toIdentifier(query: string, source: string): string {
  const q = query.trim().replace(/^<|>$/g, '');
  if (/^https?:\/\//i.test(q) || /^spotify:/i.test(q) || /^radio:/i.test(q) || /^[a-z]+search:/i.test(q)) return q;
  return `${source}:${q}`;
}

function sourceLabel(t: Track): string {
  const src = (t.pluginInfo.source as string | undefined) ?? t.info.sourceName;
  const via = t.pluginInfo.audioFrom as string | undefined;
  return via ? `${src} → audio from ${via}` : String(src);
}

function userVoiceChannel(i: { member: unknown }): { id: string; joinable: boolean } | null {
  const m = i.member as GuildMember | null;
  const ch = m?.voice?.channel;
  return ch ? { id: ch.id, joinable: ch.joinable } : null;
}

// ------------------------------------------------------------------ embeds and buttons
export function nowPlayingEmbed(p: GuildPlayer): EmbedBuilder {
  const cur = p.current;
  if (!cur) return infoEmbed('Nothing is playing.');
  const t = cur.track;
  const pos = p.position();
  const len = t.info.isStream ? 0 : t.info.length;
  const e = new EmbedBuilder()
    .setColor(PURPLE)
    .setAuthor({ name: p.paused ? '⏸ Paused' : '▶ Now playing' })
    .setTitle(truncate(t.info.title || 'Unknown title', 250))
    .setDescription(`${truncate(t.info.author || 'Unknown', 100)}\n${progressBar(pos, len)}\n\`${fmtTime(pos)} / ${t.info.isStream ? 'LIVE' : fmtTime(t.info.length)}\``);
  if (t.info.uri && /^https?:\/\//.test(t.info.uri)) e.setURL(t.info.uri);
  if (t.info.artworkUrl) e.setThumbnail(t.info.artworkUrl);
  const fx = Object.keys(p.filters);
  e.addFields(
    { name: 'Source', value: truncate(sourceLabel(t), 100), inline: true },
    { name: 'Requested by', value: `<@${cur.requesterId}>`, inline: true },
    { name: 'Up next', value: p.queue[0] ? truncate(p.queue[0].track.info.title, 60) : p.loop === 'off' ? 'nothing' : `loop ${p.loop}`, inline: true },
    { name: 'Volume', value: `${p.volume}%`, inline: true },
    { name: 'Loop', value: p.loop, inline: true },
    { name: 'Crossfade', value: p.crossfade.durationMs ? `${p.crossfade.durationMs} ms (${p.crossfade.mode})` : 'off', inline: true },
    { name: 'Filters', value: fx.length ? truncate(fx.join(', '), 200) : 'none', inline: true },
    { name: 'Voice ping', value: p.ping >= 0 ? `${p.ping} ms` : 'n/a', inline: true },
  );
  return e;
}

export function controlRows(p: GuildPlayer): ActionRowBuilder<ButtonBuilder>[] {
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId('aw:prev').setEmoji('⏮').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('aw:pause').setEmoji(p.paused ? '▶️' : '⏸').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('aw:skip').setEmoji('⏭').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('aw:loop').setEmoji(p.loop === 'track' ? '🔂' : '🔁').setStyle(p.loop === 'off' ? ButtonStyle.Secondary : ButtonStyle.Success),
    new ButtonBuilder().setCustomId('aw:shuffle').setEmoji('🔀').setStyle(ButtonStyle.Secondary),
  );
  const row2 = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId('aw:stop').setEmoji('⏹').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId('aw:refresh').setEmoji('🔄').setStyle(ButtonStyle.Secondary),
  );
  return [row, row2];
}

function queueEmbed(p: GuildPlayer, page: number): EmbedBuilder {
  const per = 10;
  const pages = Math.max(1, Math.ceil(p.queue.length / per));
  const pg = Math.min(Math.max(1, page), pages);
  const lines = p.queue.slice((pg - 1) * per, pg * per).map((e, idx) => `**${(pg - 1) * per + idx + 1}.** ${trackLine(e.track)}`);
  const total = p.queue.reduce((s, e) => s + (e.track.info.isStream ? 0 : e.track.info.length), 0);
  const e = new EmbedBuilder().setColor(PURPLE).setTitle('Queue');
  if (p.current) e.addFields({ name: 'Now playing', value: trackLine(p.current.track) });
  e.setDescription(lines.length ? lines.join('\n') : 'The queue is empty.');
  e.setFooter({ text: `Page ${pg}/${pages} • ${p.queue.length} songs • ${fmtDuration(total)} • loop: ${p.loop} • crossfade: ${p.crossfade.durationMs ? `${p.crossfade.durationMs} ms` : 'off'}` });
  return e;
}

// ------------------------------------------------------------------ search results waiting for a pick
const pendingSearch = new Map<string, { tracks: Track[]; userId: string; timer: NodeJS.Timeout }>();

// ------------------------------------------------------------------ handlers
type Handler = (ctx: Ctx, i: ChatInputCommandInteraction) => Promise<void>;

/** the player of this server, only when the user sits in the same voice channel */
async function controlledPlayer(ctx: Ctx, i: ChatInputCommandInteraction | ButtonInteraction): Promise<GuildPlayer | null> {
  const p = i.guildId ? ctx.getPlayer(i.guildId) : undefined;
  if (!p) {
    await i.reply({ embeds: [errorEmbed('Nothing is playing here.')], flags: EPHEMERAL });
    return null;
  }
  const vc = userVoiceChannel(i);
  if (!vc || vc.id !== p.voiceChannelId) {
    await i.reply({ embeds: [errorEmbed('Join my voice channel first.')], flags: EPHEMERAL });
    return null;
  }
  return p;
}

async function loadFor(ctx: Ctx, i: ChatInputCommandInteraction, query: string, source: string) {
  const identifier = toIdentifier(query, source);
  try {
    return await ctx.node.loadTracks(identifier);
  } catch (e) {
    await i.editReply({ embeds: [errorEmbed(`AnyaWave error: ${errMsg(e)}`)] });
    return null;
  }
}

const play: Handler = async (ctx, i) => {
  const vc = userVoiceChannel(i);
  if (!i.guildId || !vc) {
    await i.reply({ embeds: [errorEmbed('Join a voice channel first.')], flags: EPHEMERAL });
    return;
  }
  if (!vc.joinable) {
    await i.reply({ embeds: [errorEmbed('I cannot join your voice channel (missing Connect permission or it is full).')], flags: EPHEMERAL });
    return;
  }
  const existing = ctx.getPlayer(i.guildId);
  if (existing?.current && existing.voiceChannelId && existing.voiceChannelId !== vc.id) {
    await i.reply({ embeds: [errorEmbed(`I am already playing in <#${existing.voiceChannelId}>.`)], flags: EPHEMERAL });
    return;
  }
  await i.deferReply();
  const query = i.options.getString('query', true);
  const source = i.options.getString('source') ?? config.defaultSource;
  const res = await loadFor(ctx, i, query, source);
  if (!res) return;

  let tracks: Track[] = [];
  let title = '';
  switch (res.loadType) {
    case 'track':
      tracks = [res.data];
      break;
    case 'search':
      tracks = res.data.slice(0, 1);
      break;
    case 'playlist':
      tracks = res.data.tracks.slice(0, config.maxPlaylistTracks);
      title = res.data.info.name;
      break;
    case 'empty':
      await i.editReply({ embeds: [errorEmbed('No matches. Try another link, or pick a source with the `source` option.')] });
      return;
    case 'error':
      await i.editReply({ embeds: [errorEmbed(res.data.message)] });
      return;
  }
  if (!tracks.length) {
    await i.editReply({ embeds: [errorEmbed('No matches.')] });
    return;
  }

  const p = ctx.ensurePlayer(i.guildId, i.channelId);
  p.textChannelId = i.channelId;
  try {
    await p.join(vc.id);
    const pos = await p.add(tracks.map((t) => makeEntry(t, i.user.id)), i.options.getBoolean('next') ? 'next' : 'end');
    const first = tracks[0]!;
    const e = new EmbedBuilder().setColor(PURPLE);
    if (tracks.length > 1) {
      e.setTitle('Playlist added').setDescription(`**${mdLabel(title || 'Playlist')}**: ${tracks.length} songs\nFirst: ${trackLine(first)}`);
    } else {
      e.setTitle(pos === 0 ? 'Starting' : `Added to the queue (#${pos})`).setDescription(trackLine(first));
    }
    if (first.info.artworkUrl) e.setThumbnail(first.info.artworkUrl);
    e.setFooter({ text: `Source: ${sourceLabel(first)}` });
    await i.editReply({ embeds: [e] });
  } catch (e) {
    await i.editReply({ embeds: [errorEmbed(errMsg(e))] });
  }
};

const search: Handler = async (ctx, i) => {
  if (!userVoiceChannel(i)) {
    await i.reply({ embeds: [errorEmbed('Join a voice channel first.')], flags: EPHEMERAL });
    return;
  }
  await i.deferReply({ flags: EPHEMERAL });
  const res = await loadFor(ctx, i, i.options.getString('query', true), i.options.getString('source') ?? config.defaultSource);
  if (!res) return;
  let tracks: Track[] = [];
  if (res.loadType === 'search') tracks = res.data;
  else if (res.loadType === 'track') tracks = [res.data];
  else if (res.loadType === 'playlist') tracks = res.data.tracks;
  else if (res.loadType === 'error') {
    await i.editReply({ embeds: [errorEmbed(res.data.message)] });
    return;
  }
  await showPicker(i, tracks.slice(0, 10));
};

/** the "pick one" menu of /search and /radio search (the interaction is already deferred) */
async function showPicker(i: ChatInputCommandInteraction, tracks: Track[]): Promise<void> {
  if (!tracks.length) {
    await i.editReply({ embeds: [errorEmbed('No matches.')] });
    return;
  }
  const old = pendingSearch.get(i.id);
  if (old) clearTimeout(old.timer);
  const timer = setTimeout(() => pendingSearch.delete(i.id), 120000);
  pendingSearch.set(i.id, { tracks, userId: i.user.id, timer });
  const menu = new StringSelectMenuBuilder()
    .setCustomId(`aw:pick:${i.id}`)
    .setPlaceholder('Pick a song')
    .addOptions(tracks.map((t, idx) => ({
      label: truncate(t.info.title || 'Unknown', 100),
      description: truncate(`${t.info.author || 'Unknown'} • ${t.info.isStream ? 'LIVE' : fmtTime(t.info.length)}`, 100),
      value: String(idx),
    })));
  await i.editReply({ content: 'Pick one:', components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)] });
}

const nowplaying: Handler = async (ctx, i) => {
  const p = i.guildId ? ctx.getPlayer(i.guildId) : undefined;
  if (!p?.current) {
    await i.reply({ embeds: [errorEmbed('Nothing is playing here.')], flags: EPHEMERAL });
    return;
  }
  await i.reply({ embeds: [nowPlayingEmbed(p)], components: controlRows(p) });
};

const simple = (fn: (p: GuildPlayer, i: ChatInputCommandInteraction) => Promise<string>): Handler => async (ctx, i) => {
  const p = await controlledPlayer(ctx, i);
  if (!p) return;
  try {
    await i.reply({ embeds: [infoEmbed(await fn(p, i))] });
  } catch (e) {
    await i.reply({ embeds: [errorEmbed(errMsg(e))], flags: EPHEMERAL });
  }
};

const pause = simple(async (p) => {
  if (p.paused) return 'Already paused.';
  await p.setPaused(true);
  return '⏸ Paused.';
});
const resume = simple(async (p) => {
  if (!p.paused) return 'Not paused.';
  await p.setPaused(false);
  return '▶️ Resumed.';
});
const skip = simple(async (p) => {
  const title = p.current?.track.info.title ?? 'the song';
  await p.skip();
  return `⏭ Skipped **${mdLabel(title)}**.`;
});
const previous = simple(async (p) => ((await p.previous()) ? '⏮ Going back.' : 'There is no previous song.'));
const stop = simple(async (p) => {
  await p.stop();
  return '⏹ Stopped and cleared the queue.';
});
const shuffle = simple(async (p) => {
  await p.shuffle();
  return `🔀 Shuffled ${p.queue.length} songs.`;
});
const clear = simple(async (p) => `🧹 Removed ${await p.clear()} songs from the queue.`);
const loop = simple(async (p, i) => {
  const mode = i.options.getString('mode', true) as LoopMode;
  await p.setLoop(mode);
  return `🔁 Loop: **${mode}**`;
});
const volume = simple(async (p, i) => {
  const v = i.options.getInteger('level', true);
  await p.setVolume(v);
  return `🔊 Volume: **${v}%**${v > 150 ? '\nAbove 150% the limiter works hard; lower it if it sounds harsh.' : ''}`;
});
const seek = simple(async (p, i) => {
  const ms = parseTime(i.options.getString('time', true));
  const cur = p.current?.track.info;
  if (ms === null) return 'I did not understand that time. Try `1:23`, `83` or `1h2m3s`.';
  if (!cur || cur.isStream || !cur.isSeekable) return 'This song cannot be seeked.';
  if (cur.length && ms >= cur.length) return `That is past the end (${fmtTime(cur.length)}).`;
  await p.seek(ms);
  return `⏩ Jumped to **${fmtTime(ms)}**.`;
});
const remove = simple(async (p, i) => {
  const e = await p.remove(i.options.getInteger('position', true));
  return e ? `🗑 Removed ${trackLink(e.track)}.` : 'No song at that position.';
});
const skipto = simple(async (p, i) => ((await p.skipTo(i.options.getInteger('position', true))) ? '⏭ Jumped.' : 'No song at that position.'));

const leave: Handler = async (ctx, i) => {
  const p = await controlledPlayer(ctx, i);
  if (!p) return;
  await p.destroy(true);
  await i.reply({ embeds: [infoEmbed('👋 Left the voice channel.')] });
};

const queue: Handler = async (ctx, i) => {
  const p = i.guildId ? ctx.getPlayer(i.guildId) : undefined;
  if (!p?.current && !p?.queue.length) {
    await i.reply({ embeds: [errorEmbed('The queue is empty.')], flags: EPHEMERAL });
    return;
  }
  await i.reply({ embeds: [queueEmbed(p, i.options.getInteger('page') ?? 1)] });
};

const crossfade: Handler = async (ctx, i) => {
  const ms = i.options.getInteger('duration');
  const mode = (i.options.getString('mode') ?? 'smart') as 'smart' | 'fixed';
  const p = await controlledPlayer(ctx, i);
  if (!p) return;
  if (ms === null) {
    await i.reply({ embeds: [infoEmbed(`Crossfade: **${p.crossfade.durationMs ? `${p.crossfade.durationMs} ms (${p.crossfade.mode})` : 'off'}**\nUse \`/crossfade duration:4000\` to turn it on, \`duration:0\` to turn it off.`)] });
    return;
  }
  try {
    await p.setCrossfade(ms, mode);
    await i.reply({ embeds: [infoEmbed(ms > 0 ? `🎚 Crossfade: **${ms} ms** (${mode}). It is used when a song ends and on /skip.` : '🎚 Crossfade is off (songs still switch without a gap).')] });
  } catch (e) {
    await i.reply({ embeds: [errorEmbed(errMsg(e))], flags: EPHEMERAL });
  }
};

// ---- filters
function num(i: ChatInputCommandInteraction, name: string): number | null {
  return i.options.getNumber(name);
}

/** collect the given numeric options into an object; null when none was given */
function pick(i: ChatInputCommandInteraction, names: string[]): Record<string, number> | null {
  const o: Record<string, number> = {};
  for (const n of names) {
    const v = num(i, n);
    if (v !== null) o[n] = v;
  }
  return Object.keys(o).length ? o : null;
}

function parseEqualizer(text: string): { band: number; gain: number }[] {
  const out: { band: number; gain: number }[] = [];
  for (const part of text.split(',')) {
    const [b, g] = part.split(':').map((s) => s.trim());
    const band = Number(b);
    const gain = Number(g);
    if (!Number.isInteger(band) || band < 0 || band > 14 || !Number.isFinite(gain) || gain < -0.25 || gain > 1) {
      throw new Error(`Bad equalizer entry "${part.trim()}". Use band:gain with band 0-14 and gain -0.25 to 1.`);
    }
    out.push({ band, gain });
  }
  return out;
}

function parseParametric(text: string): { type: string; frequency: number; gain: number; q: number }[] {
  const out: { type: string; frequency: number; gain: number; q: number }[] = [];
  for (const part of text.split(';')) {
    if (!part.trim()) continue;
    const [type, f, g, q] = part.split(':').map((s) => s.trim());
    const frequency = Number(f);
    const gain = Number(g);
    const qq = q === undefined || q === '' ? 1 : Number(q);
    if (!type || !Number.isFinite(frequency) || !Number.isFinite(gain) || !Number.isFinite(qq)) {
      throw new Error(`Bad parametric entry "${part.trim()}". Use type:frequency:gain:q, for example peaking:1000:3:1.`);
    }
    out.push({ type, frequency, gain, q: qq });
  }
  if (!out.length) throw new Error('Give at least one band.');
  return out;
}

const filtersCmd: Handler = async (ctx, i) => {
  const sub = i.options.getSubcommand();
  const p = await controlledPlayer(ctx, i);
  if (!p) return;
  if (sub === 'show') {
    await i.reply({ embeds: [infoEmbed(`Active filters:\n${codeBlock(p.filters)}`)] });
    return;
  }
  const f: Record<string, unknown> = { ...p.filters };
  const merge = (key: string, values: Record<string, unknown>): void => {
    const old = f[key];
    f[key] = { ...(old && typeof old === 'object' ? (old as Record<string, unknown>) : {}), ...values };
  };
  let label = sub;
  try {
    switch (sub) {
      case 'clear':
        for (const k of Object.keys(f)) delete f[k];
        break;
      case 'preset':
        f.preset = i.options.getString('name', true);
        label = `preset ${f.preset as string}`;
        break;
      case 'timescale':
      case 'tremolo':
      case 'vibrato': {
        const names = sub === 'timescale' ? ['speed', 'pitch', 'rate'] : ['frequency', 'depth'];
        const v = pick(i, names);
        if (!v) throw new Error('Give at least one value.');
        merge(sub, v);
        break;
      }
      case 'rotation':
        f.rotation = { rotationHz: num(i, 'hz') ?? 0.2 };
        break;
      case 'karaoke':
        f.karaoke = { level: num(i, 'level') ?? 1, monoLevel: 1, filterBand: 220, filterWidth: 100 };
        break;
      case 'lowpass':
        f.lowPass = { smoothing: num(i, 'smoothing') ?? 20 };
        break;
      case 'equalizer':
        f.equalizer = parseEqualizer(i.options.getString('bands', true));
        break;
      case 'parametric':
        f.parametricEq = parseParametric(i.options.getString('bands', true));
        break;
      case 'reverb': {
        const v = pick(i, ['room', 'damping', 'wet', 'dry']);
        if (!v) throw new Error('Give at least one value.');
        merge('reverb', v);
        break;
      }
      case 'echo': {
        const v = pick(i, ['delay', 'feedback', 'mix']);
        if (!v) throw new Error('Give at least one value.');
        merge('echo', v);
        break;
      }
      case 'stereo': {
        const v: Record<string, unknown> = { ...(pick(i, ['width', 'balance']) ?? {}) };
        const mono = i.options.getBoolean('mono');
        const swap = i.options.getBoolean('swap');
        if (mono !== null) v.mono = mono;
        if (swap !== null) v.swap = swap;
        if (!Object.keys(v).length) throw new Error('Give at least one value.');
        merge('stereo', v);
        break;
      }
      case 'compressor': {
        const v = pick(i, ['threshold', 'ratio', 'attack', 'release', 'makeup']);
        if (!v) throw new Error('Give at least one value.');
        merge('compressor', v);
        break;
      }
      case 'limiter': {
        const v: Record<string, unknown> = {};
        const ceiling = num(i, 'ceiling');
        const enabled = i.options.getBoolean('enabled');
        if (ceiling !== null) v.ceiling = Math.min(0, ceiling);
        if (enabled !== null) v.enabled = enabled;
        if (!Object.keys(v).length) v.ceiling = -1;
        merge('limiter', v);
        break;
      }
      case 'preamp':
        f.preamp = num(i, 'db') ?? 0;
        break;
      case 'raw': {
        const parsed: unknown = JSON.parse(i.options.getString('json', true));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('The JSON must be an object like {"timescale":{"speed":1.2}}.');
        for (const k of Object.keys(f)) delete f[k];
        Object.assign(f, parsed);
        break;
      }
      default:
        throw new Error('Unknown filter command.');
    }
    await p.setFilters(f);
    await i.reply({ embeds: [infoEmbed(`🎛 Filters updated (${label}). Active:\n${codeBlock(f, 1200)}\nThe sound changes within about a second.`)] });
  } catch (e) {
    const msg = e instanceof SyntaxError ? `That is not valid JSON: ${e.message}` : errMsg(e);
    await i.reply({ embeds: [errorEmbed(msg)], flags: EPHEMERAL });
  }
};

// ---- node + hi-fi
const nodeCmd: Handler = async (ctx, i) => {
  const sub = i.options.getSubcommand();
  const ownerOnly = sub === 'probe' || sub === 'sc';
  if (ownerOnly && !isOwner(i.user.id)) {
    await i.reply({ embeds: [errorEmbed('Only the bot owners (OWNER_IDS) can use this.')], flags: EPHEMERAL });
    return;
  }
  await i.deferReply({ flags: ownerOnly ? EPHEMERAL : undefined });
  try {
    if (sub === 'info') {
      const [info, ver] = await Promise.all([ctx.node.info(), ctx.node.version().catch(() => '?')]);
      const plugins = (info.plugins as { name: string; description?: string }[] | undefined) ?? [];
      const e = new EmbedBuilder().setColor(PURPLE).setTitle('AnyaWave')
        .addFields(
          { name: 'Version', value: `${ver} (API ${info.version?.semver ?? '?'})`, inline: true },
          { name: 'Features', value: Object.entries(info.features ?? {}).map(([k, v]) => `${v ? '✅' : '❌'} ${k}`).join('\n') || 'n/a', inline: true },
          { name: 'Source managers', value: truncate((info.sourceManagers as string[] | undefined)?.join(', ') ?? 'n/a', 1000) },
          { name: 'Plugins', value: truncate(plugins.map((p) => `**${p.name}**: ${p.description ?? ''}`).join('\n') || 'none', 1000) },
          { name: 'Filters', value: truncate((info.filters as string[] | undefined)?.join(', ') ?? 'n/a', 1000) },
        );
      await i.editReply({ embeds: [e] });
    } else if (sub === 'stats') {
      const s = await ctx.node.restStats();
      const fs = s.frameStats;
      const total = fs ? fs.sent + fs.deficit : 0;
      const stutter = fs && total > 0 ? ((fs.deficit / total) * 100).toFixed(3) : '0';
      const hifi = s.hifi as { active: number; max: number } | undefined;
      const e = new EmbedBuilder().setColor(PURPLE).setTitle('AnyaWave stats')
        .addFields(
          { name: 'Players', value: `${s.players} (${s.playingPlayers} playing)`, inline: true },
          { name: 'Uptime', value: fmtDuration(s.uptime), inline: true },
          { name: 'Memory', value: `${(s.memory.used / 1048576).toFixed(0)} MB`, inline: true },
          { name: 'CPU cores', value: String(s.cpu.cores), inline: true },
          { name: 'Frames sent', value: String(fs?.sent ?? 0), inline: true },
          { name: 'Silence frames', value: String(fs?.nulled ?? 0), inline: true },
          { name: 'Underruns (stutter)', value: `${fs?.deficit ?? 0} (${stutter}%)`, inline: true },
          { name: 'Hi-fi streams', value: hifi ? `${hifi.active}/${hifi.max}` : 'n/a', inline: true },
        )
        .setFooter({ text: 'Underruns = 20 ms frames that were not ready in time. Lower is better.' });
      await i.editReply({ embeds: [e] });
    } else if (sub === 'ping') {
      const t0 = Date.now();
      const health = await ctx.node.ping();
      await ctx.node.info();
      const rest = Date.now() - t0 - health;
      const p = i.guildId ? ctx.getPlayer(i.guildId) : undefined;
      await i.editReply({ embeds: [infoEmbed(`🏓 /health: **${health} ms**\nREST (with login): **${Math.max(rest, 0)} ms**\nWebSocket: ${ctx.node.connected ? '✅ connected' : '❌ not connected'}\nVoice ping (this server): ${p && p.ping >= 0 ? `${p.ping} ms` : 'n/a'}`)] });
    } else if (sub === 'filters') {
      const s = await ctx.node.filterSchema();
      await i.editReply({ embeds: [infoEmbed(`Filter schema from the server:\n${codeBlock(s, 3500)}`)] });
    } else if (sub === 'probe') {
      const p = i.guildId ? ctx.getPlayer(i.guildId) : undefined;
      if (!p?.current) {
        await i.editReply({ embeds: [errorEmbed('Play something first: the probe tests the current song.')] });
        return;
      }
      const secs = i.options.getInteger('seconds') ?? 10;
      const r = await ctx.node.probe(playUrlOf(p.current.track), secs);
      const rf = typeof r.realtime_factor === 'number' ? r.realtime_factor : 0;
      const verdict = r.ok ? (rf >= 3 ? '✅ plenty of headroom' : rf >= 1.3 ? '⚠️ ok, but not much headroom' : '❌ too slow, expect stutter') : '❌ failed';
      await i.editReply({ embeds: [infoEmbed(`${verdict}\n${codeBlock(r, 1500)}`)] });
    } else if (sub === 'sc') {
      const r = await ctx.node.debugSoundCloud(i.options.getString('url', true));
      await i.editReply({ embeds: [infoEmbed(codeBlock(r, 3800))] });
    }
  } catch (e) {
    await i.editReply({ embeds: [errorEmbed(errMsg(e))] });
  }
};

const hifiCmd: Handler = async (ctx, i) => {
  const sub = i.options.getSubcommand();
  if (sub === 'link' && !isOwner(i.user.id)) {
    await i.reply({ embeds: [errorEmbed('Only the bot owners (OWNER_IDS) can use this: the link contains the server password.')], flags: EPHEMERAL });
    return;
  }
  await i.deferReply({ flags: sub === 'link' ? EPHEMERAL : undefined });
  try {
    if (sub === 'tiers') {
      await i.editReply({ embeds: [infoEmbed(`Hi-fi tiers:\n${codeBlock(await ctx.node.hifiTiers(), 3500)}`)] });
      return;
    }
    const p = i.guildId ? ctx.getPlayer(i.guildId) : undefined;
    if (!p?.current) {
      await i.editReply({ embeds: [errorEmbed('Play something first: the link is made for the current song.')] });
      return;
    }
    const url = ctx.node.hifiStreamUrl({
      url: playUrlOf(p.current.track),
      tier: i.options.getString('tier') ?? undefined,
      format: i.options.getString('format') ?? undefined,
      startSeconds: Math.floor(p.position() / 1000),
      filters: i.options.getBoolean('with_filters') ? p.filters : undefined,
    });
    await i.editReply({ content: `🔒 Private link (it contains the AnyaWave password, do not share it). Open it in a player that supports streaming FLAC/ALAC/WAV, for example VLC:\n<${url}>` });
  } catch (e) {
    await i.editReply({ embeds: [errorEmbed(errMsg(e))] });
  }
};

// ------------------------------------------------------------------ radio
/** a live station never ends by itself: "play now" puts it first and skips to it. Returns the queue position (0 = started). */
async function tuneIn(p: GuildPlayer, track: Track, userId: string, playNow: boolean): Promise<number> {
  const entry = makeEntry(track, userId);
  if (!playNow) return p.add([entry], 'end');
  const pos = await p.add([entry], 'next');
  if (pos !== 0) await p.skip();
  return 0;
}

const radio: Handler = async (ctx, i) => {
  const sub = i.options.getSubcommand();
  const identifier = buildRadioIdentifier({
    query: i.options.getString('query'),
    country: i.options.getString('country'),
    tag: i.options.getString('tag'),
    language: i.options.getString('language'),
    codec: i.options.getString('codec'),
    minBitrate: i.options.getInteger('min_bitrate'),
  });
  const vc = userVoiceChannel(i);
  if (!i.guildId || !vc) {
    await i.reply({ embeds: [errorEmbed('Join a voice channel first.')], flags: EPHEMERAL });
    return;
  }
  if (!identifier) {
    await i.reply({ embeds: [errorEmbed('Type a station name, or choose a country, tag or language.')], flags: EPHEMERAL });
    return;
  }
  if (sub === 'search') {
    await i.deferReply({ flags: EPHEMERAL });
    const res = await loadFor(ctx, i, identifier, 'radiosearch');
    if (!res) return;
    if (res.loadType === 'error') {
      await i.editReply({ embeds: [errorEmbed(res.data.message)] });
      return;
    }
    const tracks = res.loadType === 'search' ? res.data : res.loadType === 'track' ? [res.data] : [];
    if (!tracks.length) {
      await i.editReply({ embeds: [errorEmbed('No stations found. Try other words, or remove a filter.')] });
      return;
    }
    await showPicker(i, tracks.slice(0, 25));
    return;
  }

  if (!vc.joinable) {
    await i.reply({ embeds: [errorEmbed('I cannot join your voice channel (missing Connect permission or it is full).')], flags: EPHEMERAL });
    return;
  }
  const existing = ctx.getPlayer(i.guildId);
  if (existing?.current && existing.voiceChannelId && existing.voiceChannelId !== vc.id) {
    await i.reply({ embeds: [errorEmbed(`I am already playing in <#${existing.voiceChannelId}>.`)], flags: EPHEMERAL });
    return;
  }
  await i.deferReply();
  const res = await loadFor(ctx, i, identifier, 'radiosearch');
  if (!res) return;
  if (res.loadType === 'error') {
    await i.editReply({ embeds: [errorEmbed(res.data.message)] });
    return;
  }
  const station = res.loadType === 'search' ? res.data[0] : res.loadType === 'track' ? res.data : undefined;
  if (!station) {
    await i.editReply({ embeds: [errorEmbed('No stations found. Try other words, or remove a filter. `/radio search` shows a list to pick from.')] });
    return;
  }
  const queueIt = i.options.getBoolean('queue') ?? false;
  const p = ctx.ensurePlayer(i.guildId, i.channelId);
  p.textChannelId = i.channelId;
  try {
    await p.join(vc.id);
    const pos = await tuneIn(p, station, i.user.id, !queueIt);
    const e = new EmbedBuilder().setColor(PURPLE)
      .setTitle(pos === 0 ? '📻 Tuned in' : `📻 Added to the queue (#${pos})`)
      .setDescription(trackLine(station));
    if (station.info.artworkUrl) e.setThumbnail(station.info.artworkUrl);
    e.setFooter({ text: pos === 0 ? 'Live radio • not the right station? Try /radio search' : 'A live station never ends by itself: use /skip to move on' });
    await i.editReply({ embeds: [e] });
  } catch (err) {
    await i.editReply({ embeds: [errorEmbed(errMsg(err))] });
  }
};

/** autocomplete of /radio (country, tag, language) */
export async function handleAutocomplete(i: AutocompleteInteraction): Promise<void> {
  const f = i.options.getFocused(true);
  const choices = f.name === 'country' ? countryChoices(f.value)
    : f.name === 'tag' ? listChoices(TAGS, f.value)
    : f.name === 'language' ? listChoices(LANGUAGES, f.value)
    : [];
  await i.respond(choices.slice(0, 25));
}

const help: Handler = async (_ctx, i) => {
  const e = new EmbedBuilder().setColor(PURPLE).setTitle('AnyaWave test bot')
    .setDescription('A bot made to test every AnyaWave feature.')
    .addFields(
      { name: 'Play', value: '`/play` takes Spotify, Apple Music, Deezer, Tidal, YouTube and SoundCloud links (tracks, albums, playlists) or search text. `/search` lets you pick.' },
      { name: 'Search sources', value: 'SoundCloud `scsearch`, YouTube `ytsearch`, Apple Music `amsearch`, Deezer `dzsearch`, Tidal `tidalsearch`. Spotify has no text search on AnyaWave: paste a Spotify link.' },
      { name: 'Radio', value: '`/radio play` tunes in to the most popular matching live station, `/radio search` lets you pick. Filter by country (Thai names work too), tag, language, format and bitrate. 50,000+ stations from Radio Browser, no DRM.' },
      { name: 'Queue', value: '`/queue` `/skip` `/previous` `/skipto` `/remove` `/clear` `/shuffle` `/loop` `/stop` `/leave`' },
      { name: 'Player', value: '`/nowplaying` (with buttons) `/pause` `/resume` `/seek` `/volume`' },
      { name: 'AnyaWave', value: '`/crossfade` (gapless + crossfade) `/filters` (presets, EQ, timescale, reverb, 8D, ...) `/node` (info, stats, ping, probe) `/hifi`' },
      { name: 'Benchmark', value: 'Owner only: `/aw antutu` runs the AnyaWave Antutu test (up to 100,000 real rooms, 30 minutes) with a live card, `/aw status` `/aw stop` `/aw report`.' },
      { name: 'Tidal', value: 'Tidal links need AW_TIDAL_CLIENT_ID and AW_TIDAL_CLIENT_SECRET on the AnyaWave server.' },
    );
  await i.reply({ embeds: [e], flags: EPHEMERAL });
};

const handlers: Record<string, Handler> = {
  play, search, nowplaying, pause, resume, skip, previous, stop, leave, queue, seek, volume, loop, shuffle,
  remove, skipto, clear, crossfade, filters: filtersCmd, node: nodeCmd, hifi: hifiCmd, radio, aw: awCommand, help,
};

export async function handleCommand(ctx: Ctx, i: ChatInputCommandInteraction): Promise<void> {
  if (!i.inGuild()) {
    await i.reply({ content: 'Use me inside a server.', flags: EPHEMERAL });
    return;
  }
  const h = handlers[i.commandName];
  if (!h) {
    await i.reply({ content: 'Unknown command.', flags: EPHEMERAL });
    return;
  }
  await h(ctx, i);
}

// ------------------------------------------------------------------ buttons and select menus
export async function handleComponent(ctx: Ctx, i: ButtonInteraction | StringSelectMenuInteraction): Promise<void> {
  if (!i.inGuild()) return;

  if (i.isStringSelectMenu()) {
    const m = /^aw:pick:(\d+)$/.exec(i.customId);
    if (!m) return;
    const pending = pendingSearch.get(m[1]!);
    if (!pending) {
      await i.update({ content: 'This search expired. Run /search again.', components: [] });
      return;
    }
    if (pending.userId !== i.user.id) {
      await i.reply({ content: 'This menu belongs to someone else.', flags: EPHEMERAL });
      return;
    }
    const track = pending.tracks[Number(i.values[0])];
    const vc = userVoiceChannel(i);
    if (!track || !vc) {
      await i.update({ content: 'Join a voice channel and search again.', components: [] });
      return;
    }
    clearTimeout(pending.timer);
    pendingSearch.delete(m[1]!);
    await i.update({ content: `Adding **${mdLabel(track.info.title)}**…`, components: [] });
    try {
      const p = ctx.ensurePlayer(i.guildId, i.channelId ?? '');
      p.textChannelId = i.channelId;
      await p.join(vc.id);
      // a live station never ends by itself: picking one means "play it now"
      const pos = track.info.isStream ? await tuneIn(p, track, i.user.id, true) : await p.add([makeEntry(track, i.user.id)]);
      await i.followUp({ embeds: [infoEmbed(`${pos === 0 ? (track.info.isStream ? '📻 Tuned in' : 'Starting') : `Added to the queue (#${pos})`}: ${trackLine(track)}`)] });
    } catch (e) {
      await i.followUp({ embeds: [errorEmbed(errMsg(e))], flags: EPHEMERAL });
    }
    return;
  }

  // buttons
  const p = ctx.getPlayer(i.guildId);
  const vc = userVoiceChannel(i);
  if (!p || !vc || vc.id !== p.voiceChannelId) {
    await i.reply({ content: 'Join my voice channel to use these buttons.', flags: EPHEMERAL });
    return;
  }
  try {
    switch (i.customId) {
      case 'aw:pause':
        await p.setPaused(!p.paused);
        await i.update({ embeds: [nowPlayingEmbed(p)], components: controlRows(p) });
        break;
      case 'aw:loop':
        await p.setLoop(p.loop === 'off' ? 'queue' : p.loop === 'queue' ? 'track' : 'off');
        await i.update({ embeds: [nowPlayingEmbed(p)], components: controlRows(p) });
        break;
      case 'aw:shuffle':
        await p.shuffle();
        await i.update({ embeds: [nowPlayingEmbed(p)], components: controlRows(p) });
        break;
      case 'aw:refresh':
        await i.update({ embeds: [nowPlayingEmbed(p)], components: controlRows(p) });
        break;
      case 'aw:skip':
        await i.deferUpdate();
        await p.skip();
        break;
      case 'aw:prev':
        await i.deferUpdate();
        await p.previous();
        break;
      case 'aw:stop':
        await i.update({ embeds: [infoEmbed('⏹ Stopped.')], components: [] });
        await p.stop();
        break;
      default:
        await i.deferUpdate();
    }
  } catch (e) {
    await i.followUp({ embeds: [errorEmbed(errMsg(e))], flags: EPHEMERAL }).catch(() => undefined);
  }
}
