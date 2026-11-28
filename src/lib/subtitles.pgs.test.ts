import { describe, expect, it, vi } from 'vitest';
import { SubtitleResolver } from './subtitles';
import type { ResolvedMediaRef } from '../types/media';

describe('SubtitleResolver: faixas bitmap (PGS/VobSub)', () => {
  const media: ResolvedMediaRef = {
    mediaUrl: 'https://cdn.exemplo.test/bluray.mkv',
    mediaFingerprint: 'ih:bluray-pgs',
    title: 'Blu-ray Remux',
    audioTracks: [
      { id: '1', index: 1, label: '🇯🇵 Japonês', language: 'jpn', codec: 'dts' },
    ],
    subtitleTracks: [
      { id: '2', index: 2, label: '🇧🇷 Português [Completo]', language: 'por', codec: 'hdmv_pgs_subtitle', format: 'unknown' },
      { id: '3', index: 3, label: '🇺🇸 Inglês [Completo]', language: 'eng', codec: 'ass', format: 'ass' },
      { id: '4', index: 4, label: '🇺🇸 Inglês [Forced]', language: 'eng', codec: 'dvd_subtitle', format: 'unknown', isForced: true },
    ],
  };

  it('marca PGS/VobSub como sem suporte, ranqueia abaixo de legendas de texto e rejeita sem chamar fetch', async () => {
    const resolver = new SubtitleResolver();
    const { candidates, rankedCandidates, topCandidate } = await resolver.resolveCandidates(media, {
      preferredLanguages: ['pt-br', 'por', 'pt', 'en'],
      preferAssForAnime: true,
      requireSubtitle: true,
    });

    // Mesmo sendo PT-BR (idioma preferido), PGS perde para a faixa de texto renderizável em inglês
    expect(topCandidate?.trackId).toBe(3);
    expect(rankedCandidates.map((c) => c.trackId)).toEqual([3, 2, 4]);

    const tracks = candidates.map((c) => resolver.candidateToTrack(c));
    expect(tracks[0].unsupported).toBe(true);
    expect(tracks[1].unsupported).toBe(false);
    expect(tracks[2].unsupported).toBe(true);

    const pgsCandidate = candidates[0];
    expect(pgsCandidate.availability).toBe('failed');
    expect(pgsCandidate.errorCode).toBe('BITMAP_NOT_SUPPORTED');

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await expect(resolver.prepareCandidate(pgsCandidate)).rejects.toMatchObject({
      code: 'BITMAP_NOT_SUPPORTED',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});
