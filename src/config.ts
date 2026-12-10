import 'dotenv/config';

function required(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) {
    console.error(`[config] ${name} is missing. Copy .env.example to .env (or set it in your host's environment variables).`);
    process.exit(1);
  }
  return v;
}

function int(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) {
    console.warn(`[config] ${name}="${raw}" is not a number, using ${fallback}`);
    return fallback;
  }
  return Math.min(max, Math.max(min, n));
}

function bool(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  return !['0', 'false', 'no', 'off'].includes(raw);
}

/** "my-node.onrender.com", "http://localhost:2333/" -> "https://my-node.onrender.com", "http://localhost:2333" */
function normalizeUrl(raw: string): string {
  let u = raw.trim();
  if (!/^https?:\/\//i.test(u)) u = `https://${u}`;
  return u.replace(/\/+$/, '');
}

export const SOURCES = {
  scsearch: 'SoundCloud',
  ytsearch: 'YouTube',
  amsearch: 'Apple Music',
  dzsearch: 'Deezer',
  tidalsearch: 'Tidal',
  radiosearch: 'Radio stations',
} as const;
export type SourcePrefix = keyof typeof SOURCES;

function source(raw: string | undefined): SourcePrefix {
  const v = (raw ?? '').trim().toLowerCase();
  return (v in SOURCES ? v : 'scsearch') as SourcePrefix;
}

export const config = {
  token: required('DISCORD_TOKEN'),
  clientId: required('DISCORD_CLIENT_ID'),
  guildId: process.env.DISCORD_GUILD_ID?.trim() ?? '',
  nodeUrl: normalizeUrl(required('ANYAWAVE_URL')),
  nodePassword: required('ANYAWAVE_PASSWORD'),
  owners: new Set((process.env.OWNER_IDS ?? '').split(',').map((s) => s.trim()).filter(Boolean)),
  defaultSource: source(process.env.DEFAULT_SOURCE),
  defaultCrossfadeMs: int('DEFAULT_CROSSFADE_MS', 0, 0, 12000),
  idleLeaveSeconds: int('IDLE_LEAVE_SECONDS', 300, 0, 86400),
  aloneLeaveSeconds: int('ALONE_LEAVE_SECONDS', 120, 0, 86400),
  registerCommands: bool('REGISTER_COMMANDS', true),
  port: int('PORT', 3000, 1, 65535),
  maxPlaylistTracks: 200,
};
