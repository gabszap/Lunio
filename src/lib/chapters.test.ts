import { describe, expect, it } from 'vitest';
import { buildTimelineSegments, isEndingChapter, shouldShowNextEpisodePrompt } from './chapters';
import type { Chapter } from '../types/media';

describe('isEndingChapter', () => {
  it('reconhece variações de ED/Ending/Encerramento/Outro', () => {
    for (const title of ['ED', 'ED 1', 'ED: Ending', 'Ending', 'Ending Theme', 'Encerramento', 'Outro']) {
      expect(isEndingChapter({ startTime: 1200, endTime: 1290, title })).toBe(true);
    }
    for (const title of ['OP', 'Opening', 'Episódio', 'Part 01', 'Preview', 'Créditos iniciais', 'Outro mundo', 'O outro lado', 'Outro exemplo']) {
      expect(isEndingChapter({ startTime: 0, endTime: 90, title })).toBe(false);
    }
  });
});

describe('shouldShowNextEpisodePrompt', () => {
  const animeChapters: Chapter[] = [
    { startTime: 0, endTime: 90, title: 'OP' },
    { startTime: 90, endTime: 1320, title: 'Part A' },
    { startTime: 1320, endTime: 1410, title: 'ED' },
  ];

  it('mostra o cartão assim que entra no capítulo de encerramento (mesmo faltando 1:30)', () => {
    expect(shouldShowNextEpisodePrompt(1319.5, 1440, animeChapters)).toBe(false);
    expect(shouldShowNextEpisodePrompt(1320, 1440, animeChapters)).toBe(true);
    expect(shouldShowNextEpisodePrompt(1360, 1440, animeChapters)).toBe(true);
  });

  it('quando não há capítulo de encerramento, usa o fallback dos últimos 15 s', () => {
    const noEd: Chapter[] = [
      { startTime: 0, endTime: 90, title: 'OP' },
      { startTime: 90, endTime: 1440, title: 'Episode' },
    ];
    expect(shouldShowNextEpisodePrompt(1424, 1440, noEd)).toBe(false);
    expect(shouldShowNextEpisodePrompt(1425, 1440, noEd)).toBe(true);
    expect(shouldShowNextEpisodePrompt(1425, 1440, [])).toBe(true);
  });

  it('não dispara fallback em vídeos curtos (<= 30 s) sem capítulo de encerramento', () => {
    expect(shouldShowNextEpisodePrompt(25, 30, [])).toBe(false);
  });
});

describe('buildTimelineSegments', () => {
  it('preenche abertura fria antes do primeiro capítulo mantendo cobertura total', () => {
    const chapters: Chapter[] = [
      { startTime: 283, endTime: 381, title: 'OP' },
      { startTime: 381, endTime: 1620, title: 'Content' },
    ];
    const segments = buildTimelineSegments(chapters, 1620);
    expect(segments).toEqual([
      { start: 0, end: 283 },
      { start: 283, end: 381 },
      { start: 381, end: 1620 },
    ]);
    const total = segments.reduce((sum, s) => sum + (s.end - s.start), 0);
    expect(total).toBe(1620);
  });

  it('preenche intervalos entre capítulos e trecho final após o último capítulo', () => {
    const chapters: Chapter[] = [
      { startTime: 90, endTime: 180, title: 'OP' },
      { startTime: 1300, endTime: 1390, title: 'ED' },
    ];
    expect(buildTimelineSegments(chapters, 1440)).toEqual([
      { start: 0, end: 90 },
      { start: 90, end: 180 },
      { start: 180, end: 1300 },
      { start: 1300, end: 1390 },
      { start: 1390, end: 1440 },
    ]);
  });

  it('normaliza capítulos sobrepostos ou fora de ordem sem ultrapassar a duração', () => {
    const chapters: Chapter[] = [
      { startTime: 0, endTime: 1440, title: 'Full' },
      { startTime: 300, endTime: 400, title: 'B' },
      { startTime: 90, endTime: 180, title: 'A' },
    ];
    const segments = buildTimelineSegments(chapters, 1440);
    expect(segments).toEqual([
      { start: 0, end: 90 },
      { start: 90, end: 180 },
      { start: 180, end: 300 },
      { start: 300, end: 400 },
      { start: 400, end: 1440 },
    ]);
  });

  it('ignora ruído sub-epsilon nas bordas e entre fronteiras adjacentes', () => {
    const chapters: Chapter[] = [
      { startTime: 0.04, endTime: 89.98, title: 'OP' },
      { startTime: 90.02, endTime: 1439.9, title: 'Ep' },
    ];
    expect(buildTimelineSegments(chapters, 1440)).toEqual([
      { start: 0, end: 89.98 },
      { start: 89.98, end: 1440 },
    ]);
  });

  it('retorna segmento único quando não há capítulos ou a duração é inválida', () => {
    expect(buildTimelineSegments([], 600)).toEqual([{ start: 0, end: 600 }]);
    expect(buildTimelineSegments([{ startTime: 0, endTime: 600, title: 'Full' }], 600)).toEqual([{ start: 0, end: 600 }]);
    expect(buildTimelineSegments([{ startTime: 10, endTime: 20, title: 'OP' }], 0)).toEqual([{ start: 0, end: 1 }]);
  });
});
