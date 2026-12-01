// What the diagram calls each connected system. The program names a system by
// its own binding (`crm`); the reader knows it as "Attio". A host supplies the
// words, keyed by the adapter as the story analysis names it.

/** A module's declared event wording, as its manifest's `vocabulary.eventPhrase`:
 *  per event name (or `default`), templates in preference order, each with
 *  `{slot}` tokens. Declared here structurally; the renderer does not depend
 *  on the engine's contracts. */
export type EventPhrases = Readonly<Record<string, readonly { readonly template: string }[]>>;

/** A module manifest's own mark: one SVG path, filled unless `fill` is
 *  false (then stroked). */
export interface BrandMark {
  d: string;
  viewBox?: string;
  fill?: boolean;
}

export interface SystemWords {
  /** The system's name as a person knows it. */
  name: string;
  /** An image the viewer draws beside the system's pool: a URL, a data URI,
   *  or the module's mark, drawn in ink. */
  icon?: string | BrandMark;
  /** The module's declared wording for what starts a listen on it. */
  eventPhrase?: EventPhrases;
  /** The address a person writes to for this system's inbound listens, which
   *  fills an `{address}` slot. Only a host that has provisioned one knows it. */
  address?: string;
}

export type Vocabulary = Readonly<Record<string, SystemWords>>;

/** The first-party modules' names, for a host with nothing better (the CLI). */
export const FIRST_PARTY_VOCABULARY: Vocabulary = {
  affinity: { name: 'Affinity' },
  airtable: { name: 'Airtable' },
  ask: { name: 'Asks' },
  attio: { name: 'Attio' },
  dealroom: { name: 'Dealroom' },
  dropbox: { name: 'Dropbox' },
  email: { name: 'Email' },
  evertrace: { name: 'Evertrace' },
  forms: { name: 'Forms' },
  github: { name: 'GitHub' },
  gmail: { name: 'Gmail' },
  'google-drive': { name: 'Google Drive' },
  'google-sheets': { name: 'Google Sheets' },
  granola: { name: 'Granola' },
  slack: { name: 'Slack' },
  stripe: { name: 'Stripe' },
  telegram: { name: 'Telegram' },
  webhook: { name: 'Webhook' },
  whatsapp: { name: 'WhatsApp' },
};

/** What a module manifest says about itself, as the host has it. */
export interface ManifestWords {
  adapterType: string;
  displayName: string;
  vocabulary?: { icon?: BrandMark | null; eventPhrase?: EventPhrases };
}

/** The vocabulary a host's installed modules declare, with the inbound
 *  address the host provisioned for an adapter, where it has one. */
export function vocabularyFromManifests(
  manifests: readonly ManifestWords[],
  options: { addresses?: Readonly<Record<string, string>> } = {},
): Vocabulary {
  const words: Record<string, SystemWords> = {};
  for (const manifest of manifests) {
    const icon = manifest.vocabulary?.icon ?? undefined;
    const eventPhrase = manifest.vocabulary?.eventPhrase;
    const address = options.addresses?.[manifest.adapterType];
    words[manifest.adapterType] = {
      name: manifest.displayName,
      ...(icon === undefined ? {} : { icon: markUri(icon) }),
      ...(eventPhrase === undefined ? {} : { eventPhrase }),
      ...(address === undefined ? {} : { address }),
    };
  }
  return words;
}

const INK = '#0b0d12';

/** A mark as an image a sandboxed page can show: a `data:` SVG in ink. */
export function markUri(mark: BrandMark): string {
  const paint = mark.fill === false ? `fill="none" stroke="${INK}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"` : `fill="${INK}"`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${mark.viewBox ?? '0 0 24 24'}"><path d="${mark.d}" ${paint}/></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

/** A system's icon as an image source. */
export function iconUri(icon: string | BrandMark): string {
  return typeof icon === 'string' ? icon : markUri(icon);
}

/** A vocabulary read from JSON, refused by what is wrong with it. */
export function vocabularyFrom(value: unknown): Vocabulary {
  if (!isRecord(value)) throw new Error('a vocabulary is a JSON object of adapter → { "name": …, "icon"?: … }');
  const words: Record<string, SystemWords> = {};
  for (const [adapter, entry] of Object.entries(value)) {
    if (!isRecord(entry) || typeof entry.name !== 'string') throw new Error(`vocabulary entry "${adapter}" needs a "name" string`);
    const icon = entry.icon === undefined ? undefined : iconFrom(entry.icon, adapter);
    if (entry.address !== undefined && typeof entry.address !== 'string') throw new Error(`vocabulary entry "${adapter}": "address" is a string`);
    const eventPhrase = entry.eventPhrase === undefined ? undefined : eventPhrasesFrom(entry.eventPhrase, adapter);
    words[adapter] = {
      name: entry.name,
      ...(icon === undefined ? {} : { icon }),
      ...(eventPhrase === undefined ? {} : { eventPhrase }),
      ...(entry.address === undefined ? {} : { address: entry.address }),
    };
  }
  return words;
}

function iconFrom(value: unknown, adapter: string): string | BrandMark {
  if (typeof value === 'string') return value;
  const refused = new Error(`vocabulary entry "${adapter}": "icon" is a string or a mark { "d": …, "viewBox"?: …, "fill"?: … }`);
  if (!isRecord(value) || typeof value.d !== 'string') throw refused;
  if (value.viewBox !== undefined && typeof value.viewBox !== 'string') throw refused;
  if (value.fill !== undefined && typeof value.fill !== 'boolean') throw refused;
  return { d: value.d, ...(value.viewBox === undefined ? {} : { viewBox: value.viewBox }), ...(value.fill === undefined ? {} : { fill: value.fill }) };
}

function eventPhrasesFrom(value: unknown, adapter: string): EventPhrases {
  const refused = new Error(`vocabulary entry "${adapter}": "eventPhrase" is an object of event name → [{ "template": … }]`);
  if (!isRecord(value)) throw refused;
  const phrases: Record<string, { template: string }[]> = {};
  for (const [event, templates] of Object.entries(value)) {
    if (!Array.isArray(templates)) throw refused;
    phrases[event] = templates.map((entry) => {
      if (!isRecord(entry) || typeof entry.template !== 'string') throw refused;
      return { template: entry.template };
    });
  }
  return phrases;
}

/** The sentence a listen's module declares for it, or undefined when it
 *  declares none that renders. Plain substitution, as the hosted platform does
 *  it: the first template whose every `{slot}` has a non-empty string value
 *  wins. A path listen carries no event selection and no narrowing keys (its
 *  selection is its WHERE, which fills no slot), so only a host's `address`
 *  is available to fill. */
export function resolveEventPhrase(words: SystemWords | undefined): string | undefined {
  const phrases = words?.eventPhrase;
  if (phrases === undefined) return undefined;
  const config: Record<string, unknown> = words?.address === undefined ? {} : { address: words.address };
  for (const { template } of phrases.default ?? []) {
    const filled = fillTemplate(template, config);
    if (filled !== undefined) return filled;
  }
  return undefined;
}

function fillTemplate(template: string, config: Record<string, unknown>): string | undefined {
  let unresolved = false;
  const filled = template.replace(/\{(\w+)\}/g, (_match, slot: string) => {
    const value = config[slot];
    if (typeof value !== 'string' || value.length === 0) {
      unresolved = true;
      return '';
    }
    return value;
  });
  return unresolved ? undefined : filled;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
