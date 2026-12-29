import { Chapter } from '../types/media';
import { t } from './/i18n';

export function normalizeChapters(chapters: Chapter[], totalDuration: number = 0): Chapter[] {
  if (!chapters || chapters.length === 0) return [];

  const sorted = [...chapters].sort((a, b) => a.startTime - b.startTime);

  return sorted.map((chap, idx) => {
    let endTime = chap.endTime;
    if (endTime === undefined || endTime <= chap.startTime) {
      if (idx < sorted.length - 1) {
        endTime = sorted[idx + 1].startTime;
      } else if (totalDuration > chap.startTime) {
        endTime = totalDuration;
      } else {
        endTime = chap.startTime + 60; // fallback duration
      }
    }
    return {
      ...chap,
      endTime,
    };
  });
}

export function getCurrentChapter(currentTime: number, chapters: Chapter[]): Chapter | null {
  if (!chapters || chapters.length === 0) return null;

  for (let i = chapters.length - 1; i >= 0; i--) {
    const c = chapters[i];
    if (currentTime >= c.startTime) {
      if (c.endTime === undefined || currentTime <= c.endTime) {
        return c;
      }
    }
  }

  return chapters[0] ?? null;
}

export interface SkippableChapterInfo {
  canSkip: boolean;
  label: string;
  type: 'op' | 'ed' | 'recap' | 'preview';
  /** Onde o capítulo começa (a votação para pular é por capítulo). */
  startTime: number;
  targetTime: number;
}

export function isOpeningChapter(chapter: Chapter | null): boolean {
  if (!chapter || !chapter.title) return false;
  const title = chapter.title.trim().toLowerCase();
  return (
    /^(op|opening|abertura|intro)(\s*\d+)?$/i.test(title) ||
    /\b(opening\s+theme|tema\s+de\s+abertura|abertura|intro)\b/i.test(title) ||
    title === 'op' ||
    title.startsWith('op ') ||
    title.startsWith('op:') ||
    title.startsWith('op-')
  );
}

export function isEndingChapter(chapter: Chapter | null): boolean {
  if (!chapter || !chapter.title) return false;
  const title = chapter.title.trim().toLowerCase();
  return (
    /^(ed|ending|encerramento|outro)(\s*\d+)?$/i.test(title) ||
    /\b(ending\s+theme|tema\s+de\s+encerramento|encerramento|outro\s+(theme|song|music))\b/i.test(title) ||
    title === 'ed' ||
    title.startsWith('ed ') ||
    title.startsWith('ed:') ||
    title.startsWith('ed-')
  );
}

/**
 * Decide quando mostrar o cartão de "Próximo episódio":
 * - Se existir capítulo de encerramento (ED/Ending/Encerramento/Outro), mostra a partir do início dele.
 * - Caso contrário, usa o padrão dos últimos 15 s (para vídeos com mais de 30 s).
 */
export function shouldShowNextEpisodePrompt(currentTime: number, duration: number, chapters: Chapter[]): boolean {
  const endingChapter = chapters.find((c) => isEndingChapter(c));
  if (endingChapter) {
    return currentTime >= endingChapter.startTime;
  }
  return duration > 30 && duration - currentTime <= 15;
}

export function getSkippableChapter(currentTime: number, chapters: Chapter[]): SkippableChapterInfo | null {
  if (!chapters || chapters.length === 0) return null;

  // Procura o capítulo que engloba currentTime com margem de segurança de 1.5s antes do término
  const current = chapters.find(
    (c) => currentTime >= c.startTime && (c.endTime === undefined || currentTime < c.endTime - 1.5)
  );

  if (!current || !current.title || !current.endTime || current.endTime <= current.startTime) {
    return null;
  }

  const title = current.title.trim().toLowerCase();

  // Abertura / Opening
  if (isOpeningChapter(current)) {
    return {
      canSkip: true,
      label: t('Pular abertura'),
      type: 'op',
      startTime: current.startTime,
      targetTime: current.endTime,
    };
  }

  // Encerramento / Ending
  if (isEndingChapter(current)) {
    return {
      canSkip: true,
      label: t('Pular encerramento'),
      type: 'ed',
      startTime: current.startTime,
      targetTime: current.endTime,
    };
  }

  // Recap / Resumo
  if (
    /^(recap|resumo|previamente|previously)(\s*\d+)?$/i.test(title) ||
    /\b(recapitulando|resumo\s+anterior|previously\s+on)\b/i.test(title)
  ) {
    return {
      canSkip: true,
      label: t('Pular resumo'),
      type: 'recap',
      startTime: current.startTime,
      targetTime: current.endTime,
    };
  }

  return null;
}

export interface TimelineSegment {
  start: number;
  end: number;
}

/**
 * Particiona `[0, duration]` em segmentos contíguos e sem sobreposição a partir das fronteiras dos capítulos.
 * Garante que o trilho de capítulos cubra 100% da duração mesmo quando há trechos sem capítulo (abertura fria,
 * intervalos entre capítulos, créditos finais) ou capítulos sobrepostos/fora de ordem.
 */
export function buildTimelineSegments(chapters: Chapter[], duration: number): TimelineSegment[] {
  const safeDuration = duration > 0 && Number.isFinite(duration) ? duration : 1;
  if (!chapters || chapters.length === 0 || !(duration > 0 && Number.isFinite(duration))) {
    return [{ start: 0, end: safeDuration }];
  }

  const eps = Math.min(0.5, safeDuration * 0.005);
  const rawBoundaries: number[] = [];

  for (const chap of chapters) {
    if (Number.isFinite(chap.startTime) && chap.startTime > eps && chap.startTime < safeDuration - eps) {
      rawBoundaries.push(chap.startTime);
    }
    if (
      chap.endTime !== undefined &&
      Number.isFinite(chap.endTime) &&
      chap.endTime > eps &&
      chap.endTime < safeDuration - eps
    ) {
      rawBoundaries.push(chap.endTime);
    }
  }

  rawBoundaries.sort((a, b) => a - b);

  const points: number[] = [0];
  for (const t of rawBoundaries) {
    if (t - points[points.length - 1] > eps) {
      points.push(t);
    }
  }
  if (safeDuration - points[points.length - 1] > eps) {
    points.push(safeDuration);
  } else {
    points[points.length - 1] = safeDuration;
  }

  const segments: TimelineSegment[] = [];
  for (let i = 0; i < points.length - 1; i++) {
    if (points[i + 1] > points[i]) {
      segments.push({ start: points[i], end: points[i + 1] });
    }
  }

  return segments.length > 0 ? segments : [{ start: 0, end: safeDuration }];
}

export function formatTime(seconds: number): string {
  if (isNaN(seconds) || seconds < 0) return '00:00';
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;

  const pad = (n: number) => n.toString().padStart(2, '0');
  if (hrs > 0) {
    return `${pad(hrs)}:${pad(mins)}:${pad(secs)}`;
  }
  return `${pad(mins)}:${pad(secs)}`;
}
