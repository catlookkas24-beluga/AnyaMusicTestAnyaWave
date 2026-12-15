import {
  AttachmentBuilder,
  ChatInputCommandInteraction,
  EmbedBuilder,
  MessageFlags,
  SlashCommandBuilder,
  type Message,
} from 'discord.js';
import { config } from './config';
import type { Ctx } from './commands';
import { errMsg, fmtDuration, progressBar, truncate } from './util';

// ------------------------------------------------------------------ /aw antutu
// Starts the AnyaWave Antutu benchmark on the node (up to 100,000 real rooms, 30 minutes) and shows live progress.
// The test itself runs inside AnyaWave (/antutu/* endpoints); this file only starts it, watches it and prints the result.

const EPHEMERAL = MessageFlags.Ephemeral;
const GOLD = 0xf59e0b;
const RED = 0xef4444;
const GREEN = 0x22c55e;
const POLL_MS = 15_000;
const MAX_MISSED_POLLS = 10; // ~2.5 minutes without an answer from the node

export const antutuCommand = new SlashCommandBuilder()
  .setName('aw')
  .setDescription('AnyaWave tools (owner only)')
  .addSubcommand((s) =>
    s
      .setName('antutu')
      .setDescription('Run the AnyaWave Antutu benchmark: real rooms with real audio, DSP and UDP (30 minutes)')
      .addIntegerOption((o) => o.setName('rooms').setDescription('Highest number of rooms to try (default 100000)').setMinValue(1).setMaxValue(100_000))
      .addIntegerOption((o) => o.setName('minutes').setDescription('Length of the test in minutes (default 30)').setMinValue(1).setMaxValue(120))
      .addBooleanOption((o) => o.setName('force').setDescription('Run even if real players are playing on the node right now')),
  )
  .addSubcommand((s) => s.setName('status').setDescription('Progress of the running Antutu test'))
  .addSubcommand((s) => s.setName('stop').setDescription('Stop the running Antutu test (a report is still made)'))
  .addSubcommand((s) => s.setName('report').setDescription('Show the report of the last finished Antutu test'));

// ------------------------------------------------------------------ small helpers
const num = (v: unknown, digits = 0): string => {
  if (v === null || v === undefined) return '-';
  const x = Number(v);
  return Number.isFinite(x) ? x.toLocaleString('en-US', { maximumFractionDigits: digits }) : '-';
};
const isOwner = (id: string): boolean => config.owners.has(id);
const errEmbed = (t: string): EmbedBuilder => new EmbedBuilder().setColor(RED).setDescription(`❌ ${truncate(t, 3800)}`);
const field = (name: string, value: string, inline = true) => ({ name, value: truncate(value, 1000) || '-', inline });

type Json = Record<string, any>;

/** the live progress card */
export function progressEmbed(st: Json): EmbedBuilder {
  const elapsed = Number(st.elapsedSecs ?? 0);
  const total = Number(st.durationSecs ?? 0);
  const log: string[] = Array.isArray(st.log) ? st.log.slice(-4) : [];
  const e = new EmbedBuilder()
    .setColor(GOLD)
    .setTitle('🏁 AnyaWave Antutu')
    .setDescription(
      `**${st.phase ?? 'starting'}**\n${progressBar(elapsed, total, 16)} ${fmtDuration(elapsed * 1000)} / ${fmtDuration(total * 1000)}`,
    )
    .addFields(
      field('Rooms playing', `**${num(st.activeRooms)}** (target ${num(st.targetRooms)}, max ${num(st.maxRooms)})`),
      field('Best stable so far', `**${num(st.bestStableRooms)}** rooms`),
      field('Verified datagrams/s', `${num(st.dps)} of ${num(st.expectedDps)}`),
      field('Lateness p99', `${num(st.p99Ms, 1)} ms`),
      field('Worker load', `${num(st.workerLoadPct, 0)}%`),
      field('Memory', `${num(st.rssMB, 0)} / ${num(st.memLimitMB)} MB${st.bytesPerRoom ? ` · ${num(Number(st.bytesPerRoom) / 1024)} KB/room` : ''}`),
    );
  if (log.length) e.addFields(field('Log', '```\n' + log.join('\n') + '\n```', false));
  return e.setFooter({ text: 'Real decode + DSP + Opus + encryption + UDP for every packet · updates every 15 s' });
}

/** the final result card */
export function reportEmbed(r: Json): EmbedBuilder {
  const sc: Json = r.score ?? {};
  const res: Json = r.result ?? {};
  const peak: Json = r.peak ?? {};
  const lat: Json = r.latencyAtBest ?? {};
  const t: Json = r.totals ?? {};
  const host: Json = r.host ?? {};
  const capReached = Boolean(res.capReached);
  const held = Number(res.sustainWindowsTotal ?? 0);
  const notes: string[] = [];
  if (r.stoppedEarly) notes.push('⏹ The test was stopped before the time was up.');
  if (held > 0 && !res.verifiedByHold) notes.push('⚠ No long-hold window passed, so this number was only reached during the ramp and is not confirmed.');
  else if (held > 0 && !res.lastWindowPassed) notes.push('⚠ The last hold window failed: the machine is right at its limit.');
  if (res.limit === 'time') notes.push('⏱ The ramp ran out of time before the machine was full: run again with more minutes to find the true limit.');
  if (res.limit === 'memory') notes.push('🧠 Memory was the limit, not the CPU.');
  if (res.limit === 'cpu') notes.push('🔥 CPU was the limit.');
  if (res.limit === 'build') notes.push('🧱 The machine could not create rooms fast enough.');
  if (/debug/i.test(String(host.build ?? ''))) notes.push('⚠ This is a debug build: the numbers mean nothing. Build with --release.');

  const e = new EmbedBuilder()
    .setColor(capReached ? GREEN : GOLD)
    .setTitle(`🏆 AnyaWave Antutu: ${num(sc.total)} points · tier ${sc.tier ?? '-'}`)
    .setDescription(
      [
        `**${num(res.bestStableRooms)} rooms** played at the same time${capReached ? ' (the cap was reached 🎉)' : ''} with real audio, real DSP and real UDP.`,
        held > 0 ? `Hold test: ${num(res.sustainWindowsPassed)} of ${num(held)} windows passed.` : '',
        res.limitReason ? `Limit: ${truncate(String(res.limitReason), 300)}` : '',
        ...notes,
      ].filter(Boolean).join('\n'),
    )
    .addFields(
      field('Score parts', `rooms ${num(sc.rooms)}\nthroughput ${num(sc.throughput)}\nlatency ${num(sc.latency)}\nstability ${num(sc.stability)}`),
      field('Peak', `${num(peak.verifiedDatagramsPerSec)} verified datagrams/s\nworker load ${num(peak.workerLoadPct, 0)}%`),
      field('Lateness at best', `median ${num(lat.p50Ms, 1)} ms\np99 ${num(lat.p99Ms, 1)} ms`),
      field('Memory', `peak ${num(peak.rssMB, 0)} MB of ${num(host.memoryLimitMB)} MB\n${num(Number(peak.bytesPerRoom ?? 0) / 1024)} KB per room`),
      field('Whole run', `${num(t.datagramsVerified)} datagrams verified\n${num(t.audioHoursProcessed, 1)} h of audio · ${num(t.crossfadesCompleted)} crossfades\nmissing ${num(t.missing)} · bad ${num(Number(t.badAuth ?? 0) + Number(t.badOpus ?? 0) + Number(t.encoderErrors ?? 0))}`, false),
      field('Machine', `${host.cpuModel ?? '?'}\n${num(host.cpuThreads)} CPU threads${host.containerCpuQuota ? ` (quota ${num(host.containerCpuQuota, 2)} cores)` : ''} · ${num(host.workers)} workers + ${num(host.receivers)} receivers · ${host.frameMs} ms frames`, false),
    )
    .setFooter({ text: 'Not included: Discord itself and DAVE end-to-end encryption. Every datagram was authenticated and checked by a real UDP receiver.' });
  return e;
}

// ------------------------------------------------------------------ where the live card is shown
// An interaction reply can only be edited for 15 minutes and the test runs 30, so the card lives in the channel (or in a DM).
interface Board {
  update(e: EmbedBuilder): Promise<void>;
  final(embeds: EmbedBuilder[], files: AttachmentBuilder[]): Promise<void>;
}

async function makeBoard(i: ChatInputCommandInteraction, first: EmbedBuilder): Promise<Board> {
  let msg: Message | null = null;
  try {
    const ch = i.channel;
    if (ch && 'send' in ch) msg = await ch.send({ embeds: [first] });
  } catch {
    msg = null;
  }
  if (!msg) {
    try {
      msg = await i.user.send({ embeds: [first] });
    } catch {
      msg = null;
    }
  }
  const startedAt = Date.now();
  const viaInteraction = (): boolean => Date.now() - startedAt < 14 * 60_000;
  return {
    async update(e) {
      try {
        if (msg) await msg.edit({ embeds: [e] });
        else if (viaInteraction()) await i.editReply({ embeds: [e] });
      } catch {
        /* a failed edit must not stop the watcher */
      }
    },
    async final(embeds, files) {
      try {
        if (msg) {
          await msg.edit({ embeds });
          if (files.length) await msg.reply({ files });
        } else if (viaInteraction()) {
          await i.editReply({ embeds, files });
        } else {
          await i.user.send({ embeds, files });
        }
      } catch {
        try {
          await i.user.send({ embeds, files });
        } catch {
          /* nowhere left to show it: /aw report still works */
        }
      }
    },
  };
}

// ------------------------------------------------------------------ the watcher
let watching = false;

async function watch(ctx: Ctx, board: Board): Promise<void> {
  if (watching) return;
  watching = true;
  let missed = 0;
  try {
    for (;;) {
      await new Promise((r) => setTimeout(r, POLL_MS));
      let st: Json;
      try {
        st = await ctx.node.antutuStatus();
        missed = 0;
      } catch (e) {
        missed += 1;
        if (missed >= MAX_MISSED_POLLS) {
          await board.final([errEmbed(`Lost contact with AnyaWave (${errMsg(e)}). It may have restarted, which ends the test. Use \`/aw status\` or \`/aw report\` later.`)], []);
          return;
        }
        continue;
      }
      if (st.state === 'running') {
        await board.update(progressEmbed(st));
        continue;
      }
      if (st.state === 'failed') {
        await board.final([errEmbed(`The test failed: ${st.error ?? 'unknown error'}`)], []);
        return;
      }
      if (st.state === 'finished') {
        try {
          const r = await ctx.node.antutuReport();
          const file = new AttachmentBuilder(Buffer.from(JSON.stringify(r, null, 2)), { name: `anyawave-antutu-${Date.now()}.json` });
          await board.final([reportEmbed(r)], [file]);
        } catch (e) {
          await board.final([errEmbed(`The test finished but the report could not be read: ${errMsg(e)}`)], []);
        }
        return;
      }
      if (st.state === 'idle') {
        await board.final([errEmbed('The node has no test running any more (it probably restarted).')], []);
        return;
      }
    }
  } finally {
    watching = false;
  }
}

// ------------------------------------------------------------------ the command
export async function awCommand(ctx: Ctx, i: ChatInputCommandInteraction): Promise<void> {
  if (!isOwner(i.user.id)) {
    await i.reply({ embeds: [errEmbed('Only the bot owners (OWNER_IDS) can use /aw: the benchmark uses every CPU core of the node.')], flags: EPHEMERAL });
    return;
  }
  const sub = i.options.getSubcommand();

  if (sub === 'status') {
    await i.deferReply({ flags: EPHEMERAL });
    try {
      const st = await ctx.node.antutuStatus();
      if (st.state === 'running') await i.editReply({ embeds: [progressEmbed(st)] });
      else if (st.state === 'finished') await i.editReply({ embeds: [new EmbedBuilder().setColor(GREEN).setDescription(`✅ Finished. Best stable rooms: **${num(st.bestStableRooms)}**, score **${num(st.score?.total)}**. Use \`/aw report\`.`)] });
      else if (st.state === 'failed') await i.editReply({ embeds: [errEmbed(`The last test failed: ${st.error ?? 'unknown error'}`)] });
      else await i.editReply({ embeds: [new EmbedBuilder().setColor(GOLD).setDescription(st.hasReport ? 'No test is running. `/aw report` shows the last one.' : 'No test is running. Start one with `/aw antutu`.')] });
    } catch (e) {
      await i.editReply({ embeds: [errEmbed(errMsg(e))] });
    }
    return;
  }

  if (sub === 'stop') {
    await i.deferReply({ flags: EPHEMERAL });
    try {
      const r = await ctx.node.antutuStop();
      await i.editReply({ embeds: [new EmbedBuilder().setColor(GOLD).setDescription(r.stopping ? '⏹ Stopping. The report will be posted in a few seconds.' : `Nothing to stop: ${r.reason ?? 'no test is running'}.`)] });
    } catch (e) {
      await i.editReply({ embeds: [errEmbed(errMsg(e))] });
    }
    return;
  }

  if (sub === 'report') {
    await i.deferReply();
    try {
      const r = await ctx.node.antutuReport();
      const file = new AttachmentBuilder(Buffer.from(JSON.stringify(r, null, 2)), { name: 'anyawave-antutu.json' });
      await i.editReply({ embeds: [reportEmbed(r)], files: [file] });
    } catch (e) {
      await i.editReply({ embeds: [errEmbed(errMsg(e))] });
    }
    return;
  }

  // ---- antutu
  const rooms = i.options.getInteger('rooms') ?? 100_000;
  const minutes = i.options.getInteger('minutes') ?? 30;
  const force = i.options.getBoolean('force') ?? false;
  await i.deferReply();
  try {
    await ctx.node.antutuStart({ maxRooms: rooms, durationSecs: minutes * 60, force });
  } catch (e) {
    await i.editReply({ embeds: [errEmbed(errMsg(e))] });
    return;
  }
  const first = new EmbedBuilder()
    .setColor(GOLD)
    .setTitle('🏁 AnyaWave Antutu started')
    .setDescription(
      `Testing up to **${num(rooms)} rooms** for **${minutes} min**.\nEvery room really decodes, mixes, runs the DSP, encodes, encrypts and sends its audio over UDP to a receiver that checks every packet.\nThe live card below updates every 15 s. Use \`/aw stop\` to stop early.`,
    );
  await i.editReply({ embeds: [first] });
  const board = await makeBoard(i, progressEmbed({ phase: 'preparing the test audio', elapsedSecs: 0, durationSecs: minutes * 60, maxRooms: rooms }));
  void watch(ctx, board);
}
