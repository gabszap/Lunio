import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { findLastUsedRelease } from './lastUsedRelease';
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
