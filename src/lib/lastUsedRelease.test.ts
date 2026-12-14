import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { episodeReleaseProfile, findEquivalentEpisodeRelease, findLastUsedRelease, queuedEpisodeReleaseProfile,
  releaseDigest, rememberLastUsedRelease, rememberQueuedRelease, rememberPlayedQueuedRelease } from './lastUsedRelease';
import type { StreamOption, StreamTarget } from './streams';

afterEach(() => vi.unstubAllGlobals());

it('recupera um release antigo pelo nome só quando há uma opção correspondente', async () => {
  const target: StreamTarget = { type: 'movie', videoId: 'tt123' };
  const first: StreamOption = {
    key: 'first', sourceId: 'addon', sourceName: 'Addon', title: 'Primeira fonte', description: '',
    url: 'https://cdn.example/first.mp4', filename: 'filme.mp4',
    codecs: { dolbyVision: false, audio: [] }, level: 'ok', reasons: [],
  };
  const second = { ...first, key: 'second', url: 'https://cdn.example/second.mp4' };
  const contentKey = JSON.stringify(['movie', null, 'tt123']);
  const legacyDigest = createHash('sha256').update(JSON.stringify(['addon', ['filename', 'filme.mp4']])).digest('hex');
  vi.stubGlobal('localStorage', { getItem: () => JSON.stringify([[contentKey, legacyDigest]]) });

  await expect(findLastUsedRelease(target, [first])).resolves.toBe('first');
  await expect(findLastUsedRelease(target, [first, second])).resolves.toBeNull();
});

it('só marca o release da fila quando o item toca e guarda apenas um hash local', async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key), setItem: (key: string, value: string) => storage.set(key, value) });
  vi.stubGlobal('window', new EventTarget());
  const target: StreamTarget = { type: 'series', seriesId: 'tt123', videoId: 'tt123:1:2' };
  const ref = { type: 'series', id: 'tt123', name: 'Série', episode: { videoId: target.videoId, season: 1, episode: 2 } };
  const first: StreamOption = {
    key: 'first', sourceId: 'addon', sourceName: 'Addon', title: 'Primeira fonte', description: '',
    url: 'https://cdn.example/first.mp4?token=first-secret', filename: 'primeiro.mp4',
    codecs: { dolbyVision: false, audio: [] }, level: 'ok', reasons: [],
  };
  const second = { ...first, key: 'second', url: 'https://cdn.example/second.mp4?token=second-secret', filename: 'segundo.mp4' };

  await rememberLastUsedRelease(ref, first);
  const profile = createHash('sha256').update('profile').digest('hex');
  rememberQueuedRelease('pl_1', await releaseDigest(second), profile);
  expect(queuedEpisodeReleaseProfile('pl_1')).toBe(profile);
  await expect(findLastUsedRelease(target, [first, second])).resolves.toBe('first');
  expect([...storage.values()].join()).not.toMatch(/cdn\.example|second-secret|segundo\.mp4/);
  await rememberPlayedQueuedRelease(ref, 'pl_1');
  await expect(findLastUsedRelease(target, [first, second])).resolves.toBe('second');
});

it('compara o grupo e a edição entre episódios e exige uma fonte compatível sem ambiguidade', async () => {
  const stream = (key: string, filename?: string): StreamOption => ({
    key, filename, sourceId: 'addon', sourceName: 'Addon', title: 'Stream', description: '',
    url: `https://cdn.example/${key}.mkv`, codecs: { dolbyVision: false, audio: [] }, level: 'ok', reasons: [],
  });
  const first = stream('first', '[Erai-raws] Nia Liston - 01 [1080p][HEVC][Multiple Subtitle][112233AA].mkv');
  const second = stream('second', '[Erai-raws] Nia Liston - 02 [1080p][HEVC][Multiple Subtitle][334455BB].mkv');
  const wrongGroup = stream('wrong-group', second.filename?.replace('Erai-raws', 'AnotherGroup'));
  const wrongQuality = stream('wrong-quality', second.filename?.replace('1080p', '720p'));
  const wrongCodec = stream('wrong-codec', second.filename?.replace('HEVC', 'AV1'));
  const fromDescription = { ...second, filename: undefined, description: `1.2 GB\n${second.filename}` };
  const profile = await episodeReleaseProfile(first);
  expect(profile).toMatch(/^[0-9a-f]{64}$/);
  await expect(episodeReleaseProfile(stream('generic'))).resolves.toBeNull();
  await expect(findEquivalentEpisodeRelease(profile!, [wrongGroup, wrongQuality, wrongCodec, fromDescription])).resolves.toBe(fromDescription);
  await expect(findEquivalentEpisodeRelease(profile!, [wrongGroup, wrongQuality, { ...second, level: 'no' }])).resolves.toBeNull();
  await expect(findEquivalentEpisodeRelease(profile!, [second, fromDescription])).resolves.toBeNull();
});
