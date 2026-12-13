import type { ContinueRef } from './continueWatching';
import { buildMediaFingerprint, parseStreamIdentity } from './media';
import type { StreamOption, StreamTarget } from './streams';

export const LAST_RELEASE_KEY = 'lunio_last_releases';
export const LAST_RELEASE_CHANGE = 'lunio:last-release-changed';
const QUEUED_RELEASE_KEY = 'lunio_queued_releases';
const MAX_ENTRIES = 100;

type ReleaseEntry = [key: string, digest: string];

function contentKey(target: StreamTarget): string {
  return JSON.stringify([target.type, target.seriesId ?? null, target.videoId]);
}

function loadReleases(storageKey = LAST_RELEASE_KEY): ReleaseEntry[] {
  try {
    const entries: unknown = JSON.parse(localStorage.getItem(storageKey) || '[]');
    if (!Array.isArray(entries)) return [];
    return entries.filter((entry): entry is ReleaseEntry =>
      Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' && entry[0].length <= 500 &&
      typeof entry[1] === 'string' && /^[0-9a-f]{64}$/.test(entry[1])
    ).slice(0, MAX_ENTRIES);
  } catch {
    return [];
  }
}

/** Identifica o arquivo dentro do addon, sem guardar títulos, tokens ou links. */
export async function releaseDigest(stream: StreamOption, legacy = false): Promise<string | null> {
  const parsed = parseStreamIdentity(stream.url);
  const infoHash = stream.infoHash ?? parsed.infoHash;
  const fileIndex = stream.fileIndex ?? parsed.fileIndex;
  const filename = (stream.filename ?? parsed.filename)?.normalize('NFC').trim().toLowerCase();
  if (legacy && (infoHash || stream.videoHash || !filename)) return null;
  const identity = infoHash
    ? ['torrent', infoHash, fileIndex ?? filename ?? null]
    : stream.videoHash
      ? ['video', stream.videoHash]
      : legacy
        ? ['filename', filename]
        : ['url', buildMediaFingerprint({ url: stream.url })];
  try {
    const bytes = new TextEncoder().encode(JSON.stringify([stream.sourceId, identity]));
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}

let writes = Promise.resolve();

function saveWhenPlayed(ref: ContinueRef, selectedDigest: Promise<string | null>): Promise<void> {
  const target: StreamTarget = ref.episode
    ? { type: ref.type === 'anime' ? 'anime' : 'series', seriesId: ref.id, videoId: ref.episode.videoId }
    : { type: 'movie', videoId: ref.id };
  const key = contentKey(target);
  writes = writes.then(async () => {
    const digest = await selectedDigest;
    if (!digest) return;
    const entries: ReleaseEntry[] = [[key, digest], ...loadReleases().filter(([id]) => id !== key)];
    localStorage.setItem(LAST_RELEASE_KEY, JSON.stringify(entries.slice(0, MAX_ENTRIES)));
    window.dispatchEvent(new Event(LAST_RELEASE_CHANGE));
  }).catch(() => {
    // O navegador pode bloquear o armazenamento local.
  });
  return writes;
}

export function rememberLastUsedRelease(ref: ContinueRef, stream: StreamOption): Promise<void> {
  return saveWhenPlayed(ref, releaseDigest(stream));
}

/** IDs de itens e hashes locais, sem dados do addon ou do link no estado compartilhado da sala. */
export function rememberQueuedRelease(itemId: string, digest: string | null) {
  if (!digest) return;
  try {
    const entries: ReleaseEntry[] = [[itemId, digest], ...loadReleases(QUEUED_RELEASE_KEY).filter(([id]) => id !== itemId)];
    localStorage.setItem(QUEUED_RELEASE_KEY, JSON.stringify(entries.slice(0, MAX_ENTRIES)));
  } catch {
    // O navegador pode bloquear o armazenamento local.
  }
}

export function rememberPlayedQueuedRelease(ref: ContinueRef, itemId: string): Promise<void> {
  const selectedDigest = loadReleases(QUEUED_RELEASE_KEY).find(([id]) => id === itemId)?.[1] ?? null;
  return saveWhenPlayed(ref, Promise.resolve(selectedDigest));
}

export async function findLastUsedRelease(target: StreamTarget, options: StreamOption[]): Promise<string | null> {
  const key = contentKey(target);
  const saved = loadReleases().find(([id]) => id === key)?.[1];
  if (!saved) return null;
  const digests = await Promise.all(options.map((stream) => releaseDigest(stream)));
  const index = digests.indexOf(saved);
  if (index !== -1) return index === digests.lastIndexOf(saved) ? options[index].key : null;

  // Releases gravados antes da mudança só podem ser recuperados se o nome apontar para uma única opção.
  const legacyDigests = await Promise.all(options.map((stream) => releaseDigest(stream, true)));
  const legacyIndex = legacyDigests.indexOf(saved);
  return legacyIndex === legacyDigests.lastIndexOf(saved) ? options[legacyIndex]?.key ?? null : null;
}
