import { config } from './config';
import type { AnyaWaveNode, NodeEvent, PlayerState, Track, UpdatePlayerBody } from './node';
import { errMsg, shuffleInPlace } from './util';

export type LoopMode = 'off' | 'track' | 'queue';
export type FadeMode = 'smart' | 'fixed' | 'off';

/** One place in the queue. `uid` travels through AnyaWave inside `userData`, so every event says exactly which entry it is about. */
export interface Entry {
  uid: number;
  track: Track;
  requesterId: string;
}

let uidCounter = 0;
export function makeEntry(track: Track, requesterId: string): Entry {
  return { uid: ++uidCounter, track, requesterId };
}

function cloneEntry(e: Entry): Entry {
  return { uid: ++uidCounter, track: e.track, requesterId: e.requesterId };
}

export function uidOf(t: Track | undefined): number | null {
  const v = t?.userData?.uid;
  return typeof v === 'number' ? v : null;
}

/** what the player needs from the rest of the bot */
export interface PlayerHost {
  node: AnyaWaveNode;
  sendVoiceState(guildId: string, channelId: string | null): void;
  say(channelId: string | null, text: string): void;
  announce(player: GuildPlayer): void;
  removePlayer(guildId: string): void;
  log(msg: string): void;
}

interface Waiter {
  ok: () => void;
  fail: (e: Error) => void;
}

const HISTORY_MAX = 25;
const HANDOFF_GRACE_MS = 1500;
const RECONNECT_CODES_GIVE_UP_PER_MINUTE = 3;

/**
 * Everything for one server: queue, loop, voice hand-shake with Discord and the AnyaWave player.
 *
 * Gapless / crossfade: after every track start the bot tells AnyaWave which track comes next (`nextTrack`).
 * AnyaWave then opens it early and, when the current one ends, switches (or crossfades) by itself:
 * TrackEndEvent(finished) is directly followed by TrackStartEvent(next). If that Start does not come,
 * the bot starts the next track itself after a short grace time.
 */
export class GuildPlayer {
  queue: Entry[] = [];
  current: Entry | null = null;
  history: Entry[] = [];
  loop: LoopMode = 'off';
  volume = 100;
  paused = false;
  filters: Record<string, unknown> = {};
  crossfade: { durationMs: number; mode: FadeMode } = {
    durationMs: config.defaultCrossfadeMs,
    mode: config.defaultCrossfadeMs > 0 ? 'smart' : 'off',
  };
  textChannelId: string | null = null;
  voiceChannelId: string | null = null;
  ping = -1;
  wsConnected = false;
  destroyed = false;

  // voice hand-shake
  private sessionId: string | null = null;
  private vToken: string | null = null;
  private vEndpoint: string | null = null;
  private sentVoiceKey = '';
  private voiceReady = false;
  private waiters: Waiter[] = [];
  private reconnecting = false;
  private reconnectTimes: number[] = [];

  // playback bookkeeping
  private queuedNextUid: number | null = null;
  private loopCache: { srcUid: number; entry: Entry } | null = null;
  private lastAnnouncedEncoded: string | null = null;
  private errors = new Map<number, string>();
  private posMs = 0;
  private posAt = Date.now();
  private pendingStartPos = 0;
  private nodeDown = false;

  // timers
  private handoffTimer: NodeJS.Timeout | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private aloneTimer: NodeJS.Timeout | null = null;
  private alone = false;
  private autoPaused = false;

  constructor(readonly guildId: string, private readonly host: PlayerHost) {}

  // ================================================================ voice
  async join(channelId: string): Promise<void> {
    if (this.voiceChannelId === channelId && this.voiceReady) return;
    if (this.voiceChannelId !== channelId) {
      this.voiceReady = false;
      this.sentVoiceKey = '';
    }
    this.voiceChannelId = channelId;
    const wait = this.waitVoice(15000);
    this.host.sendVoiceState(this.guildId, channelId);
    await wait;
  }

  private waitVoice(ms: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const w: Waiter = { ok: () => {}, fail: () => {} };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((x) => x !== w);
        reject(new Error('Timed out joining the voice channel. Check that I have Connect and Speak there.'));
      }, ms);
      w.ok = () => {
        clearTimeout(timer);
        resolve();
      };
      w.fail = (e: Error) => {
        clearTimeout(timer);
        reject(e);
      };
      this.waiters.push(w);
    });
  }

  /** VOICE_STATE_UPDATE of the bot itself */
  handleVoiceState(d: { channel_id: string | null; session_id: string }): void {
    if (d.channel_id === null) {
      if (this.reconnecting || this.destroyed) return;
      this.host.say(this.textChannelId, '👋 I was disconnected from the voice channel.');
      void this.destroy(false);
      return;
    }
    this.sessionId = d.session_id;
    this.voiceChannelId = d.channel_id;
    this.trySendVoice();
  }

  /** VOICE_SERVER_UPDATE */
  handleVoiceServer(d: { token: string; endpoint: string | null }): void {
    if (!d.endpoint) return; // Discord is moving the voice server: wait for the next update
    this.vToken = d.token;
    this.vEndpoint = d.endpoint;
    this.trySendVoice();
  }

  private voiceBody(): NonNullable<UpdatePlayerBody['voice']> | null {
    if (!this.sessionId || !this.vToken || !this.vEndpoint || !this.voiceChannelId) return null;
    return { token: this.vToken, endpoint: this.vEndpoint, sessionId: this.sessionId, channelId: this.voiceChannelId };
  }

  private trySendVoice(): void {
    const voice = this.voiceBody();
    if (!voice) return;
    const key = `${voice.sessionId}|${voice.token}|${voice.endpoint}|${voice.channelId}`;
    if (key === this.sentVoiceKey) return;
    this.sentVoiceKey = key;
    this.host.node
      .updatePlayer(this.guildId, { voice, volume: this.volume, filters: this.filters, crossfade: this.crossfade })
      .then(() => {
        this.voiceReady = true;
        const ws = this.waiters;
        this.waiters = [];
        ws.forEach((w) => w.ok());
      })
      .catch((e: unknown) => {
        this.sentVoiceKey = '';
        this.host.log(`[${this.guildId}] voice update failed: ${errMsg(e)}`);
        const ws = this.waiters;
        this.waiters = [];
        ws.forEach((w) => w.fail(new Error(`AnyaWave refused the voice connection: ${errMsg(e)}`)));
      });
  }

  /** leave + join again to get a fresh Discord voice session (used after the voice websocket died) */
  private reconnectVoice(): void {
    const ch = this.voiceChannelId;
    if (!ch) return;
    this.reconnecting = true;
    this.sentVoiceKey = '';
    this.voiceReady = false;
    this.vToken = null;
    this.vEndpoint = null;
    this.sessionId = null;
    this.host.sendVoiceState(this.guildId, null);
    setTimeout(() => {
      if (this.destroyed) return;
      this.host.sendVoiceState(this.guildId, ch);
      setTimeout(() => {
        this.reconnecting = false;
      }, 5000);
    }, 800);
  }

  // ================================================================ queue API
  /** add tracks; starts playing when idle. Returns the 1-based queue position of the first added track (0 = started now). */
  async add(entries: Entry[], where: 'end' | 'next' = 'end'): Promise<number> {
    this.cancelIdle();
    const wasIdle = !this.current;
    if (where === 'next') this.queue.unshift(...entries);
    else this.queue.push(...entries);
    const firstUid = entries[0]?.uid;
    if (wasIdle) {
      await this.advance('start');
      return 0;
    }
    await this.syncNext();
    return this.queue.findIndex((e) => e.uid === firstUid) + 1;
  }

  async skip(): Promise<boolean> {
    if (!this.current) return false;
    return this.advance('skip');
  }

  async skipTo(index1: number): Promise<boolean> {
    if (index1 < 1 || index1 > this.queue.length) return false;
    this.queue.splice(0, index1 - 1);
    return this.advance('skip');
  }

  async previous(): Promise<boolean> {
    const prev = this.history.pop();
    if (!prev) {
      if (this.current) {
        await this.seek(0);
        return true;
      }
      return false;
    }
    this.clearHandoffTimer();
    if (this.current) this.queue.unshift(this.current);
    this.loopCache = null;
    await this.sendTrack(cloneEntry(prev));
    return true;
  }

  async stop(): Promise<void> {
    this.queue = [];
    this.clearHandoffTimer();
    this.current = null;
    this.queuedNextUid = null;
    this.loopCache = null;
    this.lastAnnouncedEncoded = null;
    await this.host.node.updatePlayer(this.guildId, { track: { encoded: null }, nextTrack: null });
    this.startIdle();
  }

  async shuffle(): Promise<void> {
    shuffleInPlace(this.queue);
    await this.syncNext();
  }

  async remove(index1: number): Promise<Entry | null> {
    if (index1 < 1 || index1 > this.queue.length) return null;
    const [e] = this.queue.splice(index1 - 1, 1);
    await this.syncNext();
    return e ?? null;
  }

  async clear(): Promise<number> {
    const n = this.queue.length;
    this.queue = [];
    await this.syncNext();
    return n;
  }

  async setLoop(mode: LoopMode): Promise<void> {
    this.loop = mode;
    this.loopCache = null;
    await this.syncNext();
  }

  // ================================================================ AnyaWave controls
  async setPaused(paused: boolean): Promise<void> {
    this.posMs = this.position();
    this.posAt = Date.now();
    this.paused = paused;
    await this.host.node.updatePlayer(this.guildId, { paused });
  }

  async seek(ms: number): Promise<void> {
    this.posMs = ms;
    this.posAt = Date.now();
    await this.host.node.updatePlayer(this.guildId, { position: Math.max(0, Math.floor(ms)) });
  }

  async setVolume(volume: number): Promise<void> {
    this.volume = volume;
    await this.host.node.updatePlayer(this.guildId, { volume });
  }

  async setFilters(filters: Record<string, unknown>): Promise<void> {
    this.filters = filters;
    await this.host.node.updatePlayer(this.guildId, { filters });
  }

  async setCrossfade(durationMs: number, mode: FadeMode): Promise<void> {
    this.crossfade = durationMs <= 0 || mode === 'off' ? { durationMs: 0, mode: 'off' } : { durationMs, mode };
    await this.host.node.updatePlayer(this.guildId, { crossfade: this.crossfade });
  }

  position(): number {
    if (!this.current) return 0;
    const running = !this.paused && !this.nodeDown;
    const p = this.posMs + (running ? Date.now() - this.posAt : 0);
    const info = this.current.track.info;
    return Math.max(0, info.length > 0 && !info.isStream ? Math.min(p, info.length) : p);
  }

  // ================================================================ advancing and the next-track hand-off
  private pushHistory(e: Entry): void {
    this.history.push(e);
    if (this.history.length > HISTORY_MAX) this.history.shift();
  }

  private userData(e: Entry): Record<string, unknown> {
    return { uid: e.uid, by: e.requesterId };
  }

  private loopClone(src: Entry): Entry {
    if (this.loopCache?.srcUid === src.uid) return this.loopCache.entry;
    const entry = cloneEntry(src);
    this.loopCache = { srcUid: src.uid, entry };
    return entry;
  }

  /** the entry AnyaWave should play after the current one */
  private peekNext(): Entry | null {
    if (!this.current) return null;
    if (this.loop === 'track') return this.loopClone(this.current);
    const head = this.queue[0];
    if (head) return head;
    if (this.loop === 'queue') return this.loopClone(this.current);
    return null;
  }

  /** make AnyaWave's `nextTrack` match what we would play next */
  async syncNext(force = false): Promise<void> {
    if (!this.current || this.destroyed) return;
    const want = this.peekNext();
    const wantUid = want?.uid ?? null;
    if (!force && wantUid === this.queuedNextUid) return;
    this.queuedNextUid = wantUid;
    try {
      await this.host.node.updatePlayer(this.guildId, {
        nextTrack: want ? { encoded: want.track.encoded, userData: this.userData(want) } : null,
      });
    } catch (e) {
      this.queuedNextUid = null;
      this.host.log(`[${this.guildId}] could not queue next track: ${errMsg(e)}`);
    }
  }

  private async sendTrack(e: Entry, positionMs = 0): Promise<void> {
    this.current = e;
    this.queuedNextUid = null;
    this.paused = false;
    this.autoPaused = false;
    this.posMs = positionMs;
    this.posAt = Date.now();
    this.pendingStartPos = positionMs;
    await this.host.node.updatePlayer(this.guildId, {
      track: { encoded: e.track.encoded, userData: this.userData(e) },
      position: positionMs,
      paused: false,
    });
  }

  /** move on to the next track by our own command (skip, or the server could not hand over by itself) */
  private async advance(reason: 'start' | 'skip' | 'end' | 'failed'): Promise<boolean> {
    this.clearHandoffTimer();
    const leaving = this.current;
    let next: Entry | null = null;
    if (leaving && reason !== 'start') {
      if (reason !== 'failed' && this.loop !== 'track') this.pushHistory(leaving);
      if (reason === 'end' && this.loop === 'track') next = this.loopClone(leaving);
      else if (reason !== 'failed' && this.loop === 'queue') this.queue.push(cloneEntry(leaving));
    }
    if (!next) next = this.queue.shift() ?? null;
    this.loopCache = null;

    if (next) {
      await this.sendTrack(next);
      return true;
    }
    this.current = null;
    this.queuedNextUid = null;
    this.lastAnnouncedEncoded = null;
    if (reason === 'skip') await this.host.node.updatePlayer(this.guildId, { track: { encoded: null } }).catch(() => undefined);
    this.host.say(this.textChannelId, '✅ The queue is finished.');
    this.startIdle();
    return false;
  }

  /** the server switched to the queued track by itself */
  private handoff(uid: number): void {
    this.clearHandoffTimer();
    const leaving = this.current;
    let entry: Entry | null = null;
    let wasLoopClone = false;
    if (this.queue[0]?.uid === uid) {
      entry = this.queue.shift() ?? null;
    } else if (this.loopCache?.entry.uid === uid) {
      entry = this.loopCache.entry;
      wasLoopClone = true;
    }
    if (!entry) return;
    if (leaving) {
      if (this.loop !== 'track') this.pushHistory(leaving);
      if (this.loop === 'queue' && !wasLoopClone) this.queue.push(cloneEntry(leaving));
    }
    this.loopCache = null;
    this.current = entry;
    this.queuedNextUid = null;
    this.pendingStartPos = 0;
    this.confirmStart();
  }

  private confirmStart(): void {
    const cur = this.current;
    if (!cur) return;
    this.posMs = this.pendingStartPos;
    this.posAt = Date.now();
    this.pendingStartPos = 0;
    if (cur.track.encoded !== this.lastAnnouncedEncoded) {
      this.lastAnnouncedEncoded = cur.track.encoded;
      this.host.announce(this);
    }
    void this.syncNext(true);
  }

  // ================================================================ events from AnyaWave
  onNodeEvent(ev: NodeEvent): void {
    switch (ev.type) {
      case 'TrackStartEvent': {
        const uid = uidOf(ev.track);
        if (uid === null) return;
        this.cancelIdle();
        if (this.current?.uid === uid) this.confirmStart();
        else if (this.queuedNextUid !== null && uid === this.queuedNextUid) this.handoff(uid);
        break;
      }
      case 'TrackEndEvent':
        this.onTrackEnd(uidOf(ev.track), ev.reason);
        break;
      case 'TrackExceptionEvent':
        this.onTrackException(uidOf(ev.track), ev.exception.message ?? ev.exception.cause ?? 'unknown error', ev.track);
        break;
      case 'WebSocketClosedEvent':
        this.onVoiceClosed(ev.code, ev.reason);
        break;
      default:
        break;
    }
  }

  private onTrackEnd(uid: number | null, reason: string): void {
    if (uid === null || this.current?.uid !== uid) return;
    if (reason === 'replaced' || reason === 'stopped' || reason === 'cleanup') return; // our own command
    if (reason === 'loadFailed') {
      const why = this.errors.get(uid) ?? 'unknown error';
      this.errors.delete(uid);
      this.host.say(this.textChannelId, `❌ Could not play **${this.current.track.info.title}**: ${why}`);
      void this.advance('failed').catch((e: unknown) => this.host.log(`[${this.guildId}] advance failed: ${errMsg(e)}`));
      return;
    }
    // finished: when a next track was queued, AnyaWave sends its TrackStartEvent right after this event
    if (this.queuedNextUid !== null) {
      this.clearHandoffTimer();
      this.handoffTimer = setTimeout(() => {
        this.handoffTimer = null;
        if (this.current?.uid === uid) {
          void this.advance('end').catch((e: unknown) => this.host.log(`[${this.guildId}] advance failed: ${errMsg(e)}`));
        }
      }, HANDOFF_GRACE_MS);
    } else {
      void this.advance('end').catch((e: unknown) => this.host.log(`[${this.guildId}] advance failed: ${errMsg(e)}`));
    }
  }

  private onTrackException(uid: number | null, message: string, track: Track): void {
    if (uid === null) return;
    this.errors.set(uid, message);
    if (this.queuedNextUid !== null && uid === this.queuedNextUid) {
      // the next track could not be opened at hand-over time; the current one keeps playing
      this.queue = this.queue.filter((e) => e.uid !== uid);
      if (this.loopCache?.entry.uid === uid) this.loopCache = null;
      this.queuedNextUid = null;
      this.host.say(this.textChannelId, `⚠️ Skipping **${track.info?.title ?? 'the next song'}**: ${message}`);
      void this.syncNext(true);
    }
  }

  private onVoiceClosed(code: number, reason: string): void {
    this.host.log(`[${this.guildId}] voice websocket closed: code=${code} reason=${reason}`);
    if (code === 4014 || this.destroyed) return; // moved or kicked: VOICE_STATE_UPDATE tells us what happened
    const now = Date.now();
    this.reconnectTimes = this.reconnectTimes.filter((t) => now - t < 60000);
    if (this.reconnectTimes.length >= RECONNECT_CODES_GIVE_UP_PER_MINUTE) {
      this.host.say(this.textChannelId, `⚠️ Voice keeps disconnecting (last code ${code}). I stop retrying: use /leave and /play again.`);
      return;
    }
    this.reconnectTimes.push(now);
    this.host.say(this.textChannelId, `⚠️ Voice connection closed (code ${code}${reason ? `: ${reason}` : ''}). Reconnecting…`);
    this.reconnectVoice();
  }

  onPlayerUpdate(state: PlayerState): void {
    if (this.nodeDown) return;
    this.posMs = state.position;
    this.posAt = Date.now();
    this.ping = state.ping;
    this.wsConnected = state.connected;
  }

  // ================================================================ AnyaWave went away / came back
  markNodeDown(): void {
    if (this.nodeDown) return;
    this.posMs = this.position();
    this.posAt = Date.now();
    this.nodeDown = true;
  }

  /** a new AnyaWave session: rebuild the player from our own state and continue where it stopped */
  async resync(): Promise<void> {
    if (this.destroyed) return;
    this.nodeDown = false;
    this.queuedNextUid = null;
    const voice = this.voiceBody();
    if (!voice) return;
    this.sentVoiceKey = `${voice.sessionId}|${voice.token}|${voice.endpoint}|${voice.channelId}`;
    const body: UpdatePlayerBody = { voice, volume: this.volume, filters: this.filters, crossfade: this.crossfade, paused: this.paused };
    if (this.current) {
      // a live station cannot be resumed at a time: it simply tunes in again
      const pos = this.current.track.info.isStream ? 0 : Math.floor(this.position());
      this.pendingStartPos = pos;
      this.posAt = Date.now();
      body.track = { encoded: this.current.track.encoded, userData: this.userData(this.current) };
      body.position = pos;
    }
    try {
      await this.host.node.updatePlayer(this.guildId, body);
      this.voiceReady = true;
      this.host.say(this.textChannelId, '🔄 AnyaWave came back. Continuing where it stopped.');
    } catch (e) {
      this.sentVoiceKey = '';
      this.host.log(`[${this.guildId}] resync failed: ${errMsg(e)}`);
    }
  }

  // ================================================================ alone / idle / destroy
  setAlone(alone: boolean): void {
    if (alone === this.alone || this.destroyed) return;
    this.alone = alone;
    if (alone) {
      if (this.current && !this.paused) {
        this.autoPaused = true;
        void this.setPaused(true).catch(() => undefined);
      }
      if (config.aloneLeaveSeconds > 0) {
        this.aloneTimer = setTimeout(() => {
          this.host.say(this.textChannelId, '👋 Everyone left, so I left too.');
          void this.destroy(true);
        }, config.aloneLeaveSeconds * 1000);
      }
    } else {
      if (this.aloneTimer) clearTimeout(this.aloneTimer);
      this.aloneTimer = null;
      if (this.autoPaused) {
        this.autoPaused = false;
        void this.setPaused(false).catch(() => undefined);
      }
    }
  }

  private startIdle(): void {
    this.cancelIdle();
    if (config.idleLeaveSeconds <= 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.current) return;
      this.host.say(this.textChannelId, '💤 Nothing was playing for a while, so I left the voice channel.');
      void this.destroy(true);
    }, config.idleLeaveSeconds * 1000);
  }

  private cancelIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private clearHandoffTimer(): void {
    if (this.handoffTimer) clearTimeout(this.handoffTimer);
    this.handoffTimer = null;
  }

  async destroy(leaveVoice = true): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;
    this.cancelIdle();
    this.clearHandoffTimer();
    if (this.aloneTimer) clearTimeout(this.aloneTimer);
    this.waiters.forEach((w) => w.fail(new Error('The player was closed.')));
    this.waiters = [];
    try {
      await this.host.node.destroyPlayer(this.guildId);
    } catch {
      /* node may be down: nothing to clean up there then */
    }
    if (leaveVoice) this.host.sendVoiceState(this.guildId, null);
    this.host.removePlayer(this.guildId);
  }
}
