import { EventEmitter } from 'node:events';
import WebSocket from 'ws';

// ------------------------------------------------------------------ Lavalink v4 / AnyaWave types
export interface TrackInfo {
  identifier: string;
  isSeekable: boolean;
  author: string;
  length: number;
  isStream: boolean;
  position: number;
  title: string;
  uri?: string | null;
  artworkUrl?: string | null;
  isrc?: string | null;
  sourceName: string;
}

export interface Track {
  encoded: string;
  info: TrackInfo;
  pluginInfo: Record<string, unknown>;
  userData: Record<string, unknown>;
}

export interface LoadError {
  message: string;
  severity: string;
  cause: string;
}

export type LoadResult =
  | { loadType: 'track'; data: Track }
  | { loadType: 'playlist'; data: { info: { name: string; selectedTrack: number }; pluginInfo: Record<string, unknown>; tracks: Track[] } }
  | { loadType: 'search'; data: Track[] }
  | { loadType: 'empty'; data: Record<string, never> }
  | { loadType: 'error'; data: LoadError };

export interface PlayerState {
  time: number;
  position: number;
  connected: boolean;
  ping: number;
}

export interface FrameStats {
  sent: number;
  nulled: number;
  deficit: number;
}

export interface NodeStats {
  players: number;
  playingPlayers: number;
  uptime: number;
  memory: { free: number; used: number; allocated: number; reservable: number };
  cpu: { cores: number; systemLoad: number; lavalinkLoad: number };
  frameStats?: FrameStats | null;
  [key: string]: unknown;
}

export interface TrackException {
  message: string | null;
  severity: string;
  cause: string;
}

export type NodeEvent =
  | { op: 'event'; type: 'TrackStartEvent'; guildId: string; track: Track }
  | { op: 'event'; type: 'TrackEndEvent'; guildId: string; track: Track; reason: string }
  | { op: 'event'; type: 'TrackExceptionEvent'; guildId: string; track: Track; exception: TrackException }
  | { op: 'event'; type: 'TrackStuckEvent'; guildId: string; track: Track; thresholdMs: number }
  | { op: 'event'; type: 'WebSocketClosedEvent'; guildId: string; code: number; reason: string; byRemote: boolean };

export interface PlayerUpdateMsg {
  op: 'playerUpdate';
  guildId: string;
  state: PlayerState;
}

/** body of PATCH /v4/sessions/{sessionId}/players/{guildId} (Lavalink v4 + AnyaWave extras) */
export interface UpdatePlayerBody {
  track?: { encoded?: string | null; identifier?: string; userData?: Record<string, unknown> };
  position?: number;
  endTime?: number | null;
  volume?: number;
  paused?: boolean;
  filters?: Record<string, unknown>;
  voice?: { token: string; endpoint: string; sessionId: string; channelId?: string };
  /** AnyaWave: crossfade + gapless hand-off */
  crossfade?: { durationMs: number; mode: 'smart' | 'fixed' | 'off' };
  /** AnyaWave: the track that follows the current one (null clears it) */
  nextTrack?: { encoded: string; userData?: Record<string, unknown> } | null;
}

export class NodeError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = 'NodeError';
  }
}

interface ErrorBody {
  message?: string;
  error?: string;
  trace?: string;
}

// ------------------------------------------------------------------ the node client
/**
 * Minimal Lavalink v4 client (REST + WebSocket) with direct access to every AnyaWave extra.
 * Events: 'ready' (ReadyMsg), 'playerUpdate', 'stats', 'event', 'disconnected', 'warn'.
 * AnyaWave has no session resume yet: after a reconnect the session is new and all players are gone.
 * The bot rebuilds them from its own state (see GuildPlayer.resync).
 */
export class AnyaWaveNode extends EventEmitter {
  sessionId: string | null = null;
  connected = false;
  stats: NodeStats | null = null;

  private ws: WebSocket | null = null;
  private attempt = 0;
  private closing = false;
  private retryTimer: NodeJS.Timeout | null = null;

  constructor(
    readonly baseUrl: string,
    private readonly password: string,
    private readonly userId: string,
    private readonly clientName = 'AnyaWave-TestBot/1.0',
  ) {
    super();
  }

  // ---------------------------------------------------------------- websocket
  connect(): void {
    if (this.closing) return;
    const url = `${this.baseUrl.replace(/^http/i, 'ws')}/v4/websocket`;
    const ws = new WebSocket(url, {
      headers: { Authorization: this.password, 'User-Id': this.userId, 'Client-Name': this.clientName },
      handshakeTimeout: 15000,
    });
    this.ws = ws;

    ws.on('open', () => {
      this.attempt = 0;
      this.connected = true;
    });

    ws.on('message', (raw: WebSocket.RawData) => {
      let msg: { op?: string; [key: string]: unknown };
      try {
        msg = JSON.parse(raw.toString()) as typeof msg;
      } catch {
        return;
      }
      this.onMessage(msg);
    });

    ws.on('error', (e: Error) => {
      const hint = /401/.test(e.message) ? ' (wrong ANYAWAVE_PASSWORD?)' : /429/.test(e.message) ? ' (locked after wrong passwords, wait a bit)' : '';
      this.emit('warn', `websocket error: ${e.message}${hint}`);
    });

    ws.on('close', (code: number, reason: Buffer) => {
      const wasConnected = this.connected;
      this.connected = false;
      this.sessionId = null;
      if (this.ws === ws) this.ws = null;
      if (wasConnected) this.emit('disconnected', code, reason.toString());
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (this.closing || this.retryTimer) return;
    const delay = Math.min(30000, 1000 * 2 ** Math.min(this.attempt++, 5));
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, delay);
  }

  private onMessage(msg: { op?: string; [key: string]: unknown }): void {
    switch (msg.op) {
      case 'ready':
        this.sessionId = String(msg.sessionId ?? '');
        this.emit('ready', msg);
        break;
      case 'playerUpdate':
        this.emit('playerUpdate', msg as unknown as PlayerUpdateMsg);
        break;
      case 'stats':
        this.stats = msg as unknown as NodeStats;
        this.emit('stats', this.stats);
        break;
      case 'event':
        this.emit('event', msg as unknown as NodeEvent);
        break;
      default:
        break;
    }
  }

  close(): void {
    this.closing = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.ws?.close(1000, 'bye');
  }

  // ---------------------------------------------------------------- REST
  private async request(method: string, path: string, body?: unknown, timeoutMs = 35000): Promise<string> {
    const headers: Record<string, string> = { Authorization: this.password };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    if (!res.ok) {
      let msg = text.slice(0, 300);
      try {
        const j = JSON.parse(text) as ErrorBody;
        msg = j.message ?? j.error ?? msg;
      } catch {
        /* plain text error */
      }
      throw new NodeError(res.status, `HTTP ${res.status}: ${msg || res.statusText}`);
    }
    return text;
  }

  private async json<T>(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<T> {
    const text = await this.request(method, path, body, timeoutMs);
    return (text ? JSON.parse(text) : undefined) as T;
  }

  private requireSession(): string {
    if (!this.sessionId) throw new NodeError(0, 'AnyaWave is not connected right now (it may be waking up or restarting). Try again in a few seconds.');
    return this.sessionId;
  }

  loadTracks(identifier: string): Promise<LoadResult> {
    return this.json<LoadResult>('GET', `/v4/loadtracks?identifier=${encodeURIComponent(identifier)}`);
  }

  decodeTrack(encoded: string): Promise<TrackInfo> {
    return this.json<TrackInfo>('GET', `/v4/decodetrack?encodedTrack=${encodeURIComponent(encoded)}`);
  }

  updatePlayer(guildId: string, body: UpdatePlayerBody, noReplace = false): Promise<unknown> {
    const sid = this.requireSession();
    return this.json('PATCH', `/v4/sessions/${sid}/players/${guildId}${noReplace ? '?noReplace=true' : ''}`, body);
  }

  async destroyPlayer(guildId: string): Promise<void> {
    if (!this.sessionId) return;
    await this.request('DELETE', `/v4/sessions/${this.sessionId}/players/${guildId}`);
  }

  info(): Promise<Record<string, any>> {
    return this.json('GET', '/v4/info');
  }

  restStats(): Promise<NodeStats> {
    return this.json('GET', '/v4/stats');
  }

  version(): Promise<string> {
    return this.request('GET', '/version', undefined, 10000);
  }

  /** AnyaWave: filter schema + presets */
  filterSchema(): Promise<Record<string, any>> {
    return this.json('GET', '/v4/filters');
  }

  /** AnyaWave: hi-fi tiers (public, no password) */
  hifiTiers(): Promise<Record<string, any>> {
    return this.json('GET', '/hifi/tiers');
  }

  /** AnyaWave debug: decode `secs` seconds of `url` and report speed (realtime_factor > 1 = fast enough) */
  probe(url: string, secs: number): Promise<Record<string, any>> {
    return this.json('GET', `/debug/probe?url=${encodeURIComponent(url)}&secs=${secs}&key=${encodeURIComponent(this.password)}`, undefined, 120000);
  }

  /** AnyaWave debug: SoundCloud diagnostics for a link */
  debugSoundCloud(url: string): Promise<Record<string, any>> {
    return this.json('GET', `/debug/sc?url=${encodeURIComponent(url)}&key=${encodeURIComponent(this.password)}`, undefined, 60000);
  }

  // ---------------------------------------------------------------- antutu benchmark (AnyaWave /antutu/*)
  antutuStart(opts: { maxRooms?: number; durationSecs?: number; force?: boolean }): Promise<Record<string, any>> {
    return this.json('POST', '/antutu/start', opts, 20000);
  }

  antutuStatus(): Promise<Record<string, any>> {
    return this.json('GET', '/antutu/status', undefined, 15000);
  }

  antutuStop(): Promise<Record<string, any>> {
    return this.json('POST', '/antutu/stop', {}, 15000);
  }

  antutuReport(): Promise<Record<string, any>> {
    return this.json('GET', '/antutu/report', undefined, 30000);
  }

  /** Round trip of GET /health in ms */
  async ping(): Promise<number> {
    const t = Date.now();
    await fetch(`${this.baseUrl}/health`, { signal: AbortSignal.timeout(15000) });
    return Date.now() - t;
  }

  /** AnyaWave: hi-fi stream URL. It contains the password: only show it to the owner, privately. */
  hifiStreamUrl(opts: { url: string; tier?: string; format?: string; startSeconds?: number; filters?: Record<string, unknown> }): string {
    const q = new URLSearchParams({ key: this.password, url: opts.url });
    if (opts.tier) q.set('tier', opts.tier);
    if (opts.format) q.set('format', opts.format);
    if (opts.startSeconds) q.set('t', String(opts.startSeconds));
    if (opts.filters && Object.keys(opts.filters).length) q.set('filters', JSON.stringify(opts.filters));
    return `${this.baseUrl}/hifi/stream?${q.toString()}`;
  }
}
