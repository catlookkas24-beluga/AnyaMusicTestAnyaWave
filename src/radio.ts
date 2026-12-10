/**
 * Helpers of the /radio command: the country / tag / language lists for autocomplete and the builder of the
 * AnyaWave `radiosearch:` identifier. No Discord or network code in here, so it is easy to test.
 *
 * AnyaWave's radio plugin (Radio Browser, 50,000+ stations) understands:
 *   radiosearch:jazz country:TH tag:lounge lang:thai codec:aac min:96   (cc:TH = two-letter country code,
 *   country:United_States = full name, "_" stands for a space)
 */

export interface RadioFilters {
  query?: string | null;
  country?: string | null;
  tag?: string | null;
  language?: string | null;
  codec?: string | null;
  minBitrate?: number | null;
}

export interface Country {
  code: string;
  en: string;
  th: string;
}

/** Codes that are valid for Intl but are not countries a radio station can be in. */
const NOT_COUNTRIES = new Set(['EU', 'UN', 'EZ', 'XA', 'XB', 'ZZ', 'QO', 'AC', 'CP', 'DG', 'EA', 'IC', 'TA']);

function buildCountries(): Country[] {
  let en: Intl.DisplayNames;
  let th: Intl.DisplayNames | null = null;
  try {
    en = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' });
  } catch {
    return [];
  }
  try {
    th = new Intl.DisplayNames(['th'], { type: 'region', fallback: 'none' });
  } catch {
    th = null;
  }
  const out: Country[] = [];
  const A = 'A'.charCodeAt(0);
  for (let i = 0; i < 26; i++) {
    for (let j = 0; j < 26; j++) {
      const code = String.fromCharCode(A + i, A + j);
      if (NOT_COUNTRIES.has(code)) continue;
      const name = en.of(code);
      if (!name || name === code || /unknown/i.test(name)) continue;
      out.push({ code, en: name, th: th?.of(code) ?? '' });
    }
  }
  return out.sort((a, b) => a.en.localeCompare(b.en));
}

/** every country, names in English and Thai (read from the Node.js runtime: no list to maintain) */
export const COUNTRIES: Country[] = buildCountries();

/** shown first, before anything is typed */
const POPULAR_COUNTRIES = ['TH', 'US', 'GB', 'JP', 'KR', 'CN', 'IN', 'ID', 'MY', 'VN', 'PH', 'SG', 'DE', 'FR', 'ES', 'IT', 'BR', 'MX', 'AU', 'CA', 'RU', 'TR', 'NL', 'PL', 'AE'];

export const TAGS = [
  'pop', 'rock', 'jazz', 'news', 'talk', 'classical', 'dance', 'electronic', 'hip hop', 'country', 'r&b', 'reggae',
  'latin', 'lofi', 'ambient', 'chillout', 'metal', 'punk', 'indie', 'folk', 'blues', 'soul', 'funk', 'house',
  'techno', 'trance', 'edm', 'oldies', '80s', '90s', '2000s', 'top 40', 'hits', 'sports', 'christian', 'kpop',
  'jpop', 'thai', 'luk thung', 'anime', 'soundtrack', 'relax', 'sleep', 'meditation', 'instrumental', 'piano',
  'acoustic', 'love songs', 'comedy', 'culture', 'public radio', 'university', 'world music', 'gospel', 'disco',
];

export const LANGUAGES = [
  'thai', 'english', 'japanese', 'korean', 'chinese', 'spanish', 'french', 'german', 'italian', 'portuguese',
  'russian', 'arabic', 'hindi', 'indonesian', 'malay', 'vietnamese', 'turkish', 'dutch', 'polish', 'swedish',
  'greek', 'hebrew', 'persian', 'tagalog', 'khmer', 'lao', 'burmese', 'ukrainian', 'czech', 'romanian',
];

export const CODECS = ['mp3', 'aac', 'ogg', 'flac'] as const;

const norm = (s: string): string => s.trim().toLowerCase();

/** "TH", "thailand", "ไทย" -> the country; undefined when it is not a known country */
export function findCountry(input: string): Country | undefined {
  const q = norm(input);
  if (!q) return undefined;
  if (/^[a-z]{2}$/.test(q)) return COUNTRIES.find((c) => c.code.toLowerCase() === q);
  return COUNTRIES.find((c) => norm(c.en) === q || (c.th && norm(c.th) === q));
}

export interface Choice {
  name: string;
  value: string;
}

const cut = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);

/** at most 25 choices (a Discord limit); the value is the two-letter code */
export function countryChoices(typed: string): Choice[] {
  const q = norm(typed);
  const label = (c: Country): Choice => ({
    name: cut(c.th && c.th !== c.en ? `${c.en} (${c.th}) · ${c.code}` : `${c.en} · ${c.code}`, 100),
    value: c.code,
  });
  if (!q) return POPULAR_COUNTRIES.map((code) => COUNTRIES.find((c) => c.code === code)).filter((c): c is Country => !!c).map(label);
  const score = (c: Country): number => {
    const en = norm(c.en);
    const th = norm(c.th);
    if (c.code.toLowerCase() === q) return 0;
    if (en.startsWith(q) || (th && th.startsWith(q))) return 1;
    if (en.includes(q) || (th && th.includes(q))) return 2;
    return 9;
  };
  return COUNTRIES.map((c) => ({ c, s: score(c) }))
    .filter((x) => x.s < 9)
    .sort((a, b) => a.s - b.s || a.c.en.localeCompare(b.c.en))
    .slice(0, 25)
    .map((x) => label(x.c));
}

/** matches of a fixed list; when nothing matches the typed text itself is offered (free text is allowed) */
export function listChoices(list: readonly string[], typed: string): Choice[] {
  const q = norm(typed);
  const hits = (q ? list.filter((x) => x.includes(q)).sort((a, b) => Number(!a.startsWith(q)) - Number(!b.startsWith(q))) : [...list]).slice(0, 25);
  if (!hits.length && q) return [{ name: cut(typed.trim(), 100), value: cut(typed.trim(), 100) }];
  return hits.map((x) => ({ name: x, value: x }));
}

/** one word for the search string: no spaces and no ":" (the plugin splits on both) */
function word(s: string): string {
  return s.trim().replace(/[\s:]+/g, '_');
}

/**
 * The AnyaWave identifier of a /radio search, or null when nothing was asked.
 * `country` may be a code, an English or a Thai name.
 */
export function buildRadioIdentifier(f: RadioFilters): string | null {
  const parts: string[] = [];
  const q = (f.query ?? '').trim().replace(/\s+/g, ' ');
  if (q) parts.push(q);
  const country = (f.country ?? '').trim();
  if (country) {
    const c = findCountry(country);
    parts.push(c ? `cc:${c.code}` : `country:${word(country)}`);
  }
  if (f.tag?.trim()) parts.push(`tag:${word(f.tag)}`);
  if (f.language?.trim()) parts.push(`lang:${word(f.language)}`);
  if (f.codec && (CODECS as readonly string[]).includes(f.codec)) parts.push(`codec:${f.codec}`);
  if (f.minBitrate && f.minBitrate > 0) parts.push(`min:${Math.floor(f.minBitrate)}`);
  if (!parts.length) return null;
  // a filter alone (for example only a country) lists that filter's most popular stations
  return `radiosearch:${parts.join(' ')}`;
}
