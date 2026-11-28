import { BoundedCache } from '../cache';
import { parseTorrentTitle } from '@viren070/parse-torrent-title';
import { extractFilenameFromUrl } from './fingerprint';

/** O vídeo principal do arquivo (só para o navegador avisar se não decodifica; o servidor nunca recodifica vídeo). */
export interface VideoInfo {
  /** Nome do codec no FFmpeg: h264, hevc, av1, vp9, vp8, mpeg4… */
  codec: string;
  /** Perfil, quando o FFmpeg informa (ex.: "Main 10"). */
  profile: string;
  /** Formato de pixel (ex.: yuv420p10le): dá a profundidade de cor. */
  pixFmt: string;
  width: number;
  height: number;
  /** Quadros por segundo (ex.: 23.98, 24, 60), quando informado pelo FFmpeg. */
  fps?: number;
  /** Bitrate da faixa de vídeo em kbps (da linha ou da tag BPS do MKV). */
  bitrateKbps?: number;
}

export interface TracksResult {
  container?: string;
  title: string;
  rawTitle: string;
  duration: number;
  /** Bitrate total do arquivo em kbps (da linha Duration do FFmpeg). */
  bitrateKbps?: number;
  parsedTorrent: any;
  audios: any[];
  subtitles: any[];
  chapters: any[];
  fonts: any[];
  /** `null` quando o arquivo não tem vídeo ou a linha não pôde ser lida. */
  video?: VideoInfo | null;
  streamUrl: string;
}

/** Resultado da inspeção por URL (evita rodar o FFmpeg de novo para o mesmo vídeo). */
export const tracksCache = new BoundedCache<TracksResult>(300, 6 * 3600 * 1000);

/**
 * A linha do vídeo principal como o FFmpeg a escreveu, para o journal: com o tempo mostra os formatos reais que
 * passam por aqui e confere o `parseVideoLine`. Sem URL nem texto longo (a linha só descreve o stream).
 */
export function videoLineForLog(stderr: string): string | null {
  for (const raw of stderr.split('\n')) {
    const line = raw.replace(/\r/g, '').trim();
    if (!/^Stream #0:\d+.*Video:/.test(line) || /attached pic/i.test(line)) continue;
    return line.replace(/https?:\/\/\S+/gi, '[url]').slice(0, 300);
  }
  return null;
}

/** Extrai bitrate em kbps de uma linha `Stream #0:N: ... 640 kb/s` do FFmpeg. */
export function parseStreamBitrateKbps(line: string): number | undefined {
  const m = line.match(/,\s*(\d+(?:\.\d+)?)\s*kb\/s\b/i);
  if (!m) return undefined;
  const kbps = Math.round(Number(m[1]));
  return Number.isFinite(kbps) && kbps > 0 ? kbps : undefined;
}

/** `Stream #0:0: Video: hevc (Main 10), yuv420p10le(tv, progressive), 3840x2160 [SAR 1:1 DAR 16:9], 24 fps…` */
export function parseVideoLine(line: string): VideoInfo | null {
  const m = line.match(/Video:\s*([A-Za-z0-9_]+)((?:\s*\([^)]*\))*)/);
  if (!m) return null;
  const size = line.match(/,\s*(\d{2,5})x(\d{2,5})\b/);
  const pix = line.match(/,\s*((?:yuvj?|gbrap?|gray|nv|p0|rgb|bgr|argb|bgra|pal)[a-z0-9]*)/i);
  const fpsMatch = line.match(/,\s*(\d+(?:\.\d+)?)\s*fps\b/i);
  const fps = fpsMatch ? Number(fpsMatch[1]) : undefined;
  const bitrateKbps = parseStreamBitrateKbps(line);
  // Os parênteses depois do codec misturam decodificador ("libdav1d"), etiqueta do contêiner ("avc1 / 0x31637661") e
  // perfil ("Main 10"): só o perfil interessa
  const profile =
    [...(m[2] || '').matchAll(/\(([^)]*)\)/g)]
      .map((g) => g[1].trim())
      .find((p) => p && !/0x[0-9a-f]+/i.test(p) && !/^(lib|native|h264_|hevc_)/i.test(p)) || '';
  const info: VideoInfo = {
    codec: m[1].toLowerCase(),
    profile,
    pixFmt: pix ? pix[1].toLowerCase() : '',
    width: size ? Number(size[1]) : 0,
    height: size ? Number(size[2]) : 0,
  };
  if (fps && Number.isFinite(fps) && fps > 0) info.fps = fps;
  if (bitrateKbps) info.bitrateKbps = bitrateKbps;
  return info;
}

/** Extrai a disposição de canais de uma linha `Stream #0:N: Audio: …` do FFmpeg (ex.: "5.1", "2.0", "1.0"). */
export function parseAudioChannels(line: string): string {
  const afterAudio = line.split(/Audio:\s*/i)[1] || '';
  const layout = afterAudio.match(/,\s*(7\.1|6\.1|5\.1|5\.0|4\.0|3\.1|3\.0|2\.1|2\.0)(?:\([^)]*\))?(?:,|\s|$)/i);
  if (layout) return layout[1];
  if (/,\s*stereo(?:\([^)]*\))?(?:,|\s|$)/i.test(afterAudio)) return '2.0';
  if (/,\s*mono(?:\([^)]*\))?(?:,|\s|$)/i.test(afterAudio)) return '1.0';
  if (/,\s*quad(?:\([^)]*\))?(?:,|\s|$)/i.test(afterAudio)) return '4.0';
  const count = afterAudio.match(/,\s*(\d+)\s+channels?(?:,|\s|$)/i);
  if (count) {
    const n = Number(count[1]);
    if (n === 1) return '1.0';
    if (n === 2) return '2.0';
    if (n === 6) return '5.1';
    if (n === 8) return '7.1';
    if (n > 0) return `${n}ch`;
  }
  return '';
}

/**
 * Limpa um título bruto de faixa (MKV) removendo redundâncias óbvias de idioma/tipo para usar como detalhe
 * complementar no seletor (ex.: "English (Honorifics)" -> "Honorifics", "English" -> "").
 */
function extractTrackDetail(rawTitle: string, baseName: string): string {
  const raw = rawTitle.trim();
  if (!raw) return '';
  const norm = (s: string) =>
    s
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();

  const genericTokens = new Set([
    ...norm(baseName).split(' '),
    'eng', 'english', 'ingles', 'us', 'uk',
    'por', 'portuguese', 'portugues', 'pt', 'br', 'brazil', 'brazilian', 'brasil', 'portugal',
    'jpn', 'japanese', 'japones', 'ja',
    'spa', 'spanish', 'espanhol', 'es', 'latino', 'castellano',
    'fre', 'fra', 'french', 'frances', 'ger', 'deu', 'german', 'alemao', 'ita', 'italian', 'italiano',
    'rus', 'russian', 'russo', 'chi', 'chinese', 'chines', 'kor', 'korean', 'coreano',
    'full', 'complete', 'completo', 'dialogue', 'subtitles', 'subtitle', 'subs', 'sub',
    'forced', 'sdh', 'cc', 'audio', 'track', 'default', 'nf',
    'stereo', 'mono', '2', '0', '5', '1', '7', 'aac', 'ac3', 'eac3', 'dd', 'ddp', 'dts', 'flac', 'opus',
  ]);

  const rawWords = norm(raw).split(' ').filter(Boolean);
  if (rawWords.length === 0 || rawWords.every((w) => genericTokens.has(w))) return '';
  return raw;
}

/** Interpreta a saída de `ffmpeg -i` (stderr): faixas de áudio/legenda/anexos, capítulos, duração e título. */
export function parseTracks(stderr: string, targetUrl: string, streamUrl: string): TracksResult {
  const audios: any[] = [];
  const subtitles: any[] = [];
  const chapters: any[] = [];
  const fonts: any[] = [];
  let video: VideoInfo | null = null;

  // Sanitiza todas as linhas removendo retornos de carro (\r do Windows) e espaços
  const rawLines = stderr.split('\n');
  const streamLines = rawLines.map((l) => l.replace(/\r/g, '').trim()).filter(Boolean);

  let currentStream: any = null;
  let currentChapter: any = null;
  let inContainerMetadata = true;
  let mediaTitle = '';

  for (const line of streamLines) {
    // Parse de Capítulos: Chapter #0:1: start 706.000000, end 802.000000
    const chapterMatch = line.match(/^Chapter #0:(\d+): start ([\d.]+), end ([\d.]+)/i);
    if (chapterMatch) {
      inContainerMetadata = false;
      currentStream = null;
      const cIndex = parseInt(chapterMatch[1], 10);
      const cStart = parseFloat(chapterMatch[2]);
      const cEnd = parseFloat(chapterMatch[3]);
      currentChapter = {
        index: cIndex,
        startTime: cStart,
        endTime: cEnd,
        title: '',
      };
      chapters.push(currentChapter);
      continue;
    }

    // Parse de Streams (suporta Audio, Subtitle, Video e Attachment para fontes embutidas)
    const streamMatch = line.match(/^Stream #0:(\d+)(?:\[[^\]]+\])?(?:\(([^)]+)\))?(?:\[[^\]]+\])?:\s*(Audio|Subtitle|Video|Attachment):\s*([^,\n\r]+)/i);
    if (streamMatch) {
      inContainerMetadata = false;
      currentChapter = null;
      const index = parseInt(streamMatch[1], 10);
      const lang = (streamMatch[2] || 'und').toLowerCase();
      const type = streamMatch[3].toLowerCase();
      const codec = streamMatch[4].trim();
      const lineLower = line.toLowerCase();
      let isMainVideo = false;
      // Primeiro vídeo de verdade (capa de álbum/anexo "attached pic" não conta)
      if (type === 'video' && !video && !lineLower.includes('attached pic')) {
        video = parseVideoLine(line);
        isMainVideo = Boolean(video);
      }
      const isForced = lineLower.includes('forced');
      const isDefault = lineLower.includes('default');

      currentStream = {
        index,
        type,
        codec,
        channels: type === 'audio' ? parseAudioChannels(line) : '',
        bitrateKbps: type === 'audio' ? parseStreamBitrateKbps(line) : undefined,
        isMainVideo,
        language: lang,
        title: '',
        rawTitle: '',
        filename: '',
        mimetype: '',
        isForced,
        isDefault,
      };

      if (type === 'audio') {
        audios.push(currentStream);
      } else if (type === 'subtitle') {
        subtitles.push(currentStream);
      } else if (type === 'attachment') {
        fonts.push(currentStream);
      }
      continue;
    }

    // Outros tipos de stream (ex.: Data/tmcd): zera o stream atual para não vazar título/BPS na faixa anterior
    if (/^Stream #0:\d+/i.test(line)) {
      inContainerMetadata = false;
      currentChapter = null;
      currentStream = null;
      continue;
    }

    // Metadados de Anexo (fontes embutidas TTF/OTF)
    const filenameMatch = line.match(/^filename\s*:\s*(.+)$/i);
    if (filenameMatch && currentStream) {
      currentStream.filename = filenameMatch[1].trim();
      if (!currentStream.title) currentStream.title = currentStream.filename;
      continue;
    }
    const mimetypeMatch = line.match(/^mimetype\s*:\s*(.+)$/i);
    if (mimetypeMatch && currentStream) {
      currentStream.mimetype = mimetypeMatch[1].trim();
      continue;
    }

    // Tag BPS do MKV (ex.: "BPS : 640000" ou "BPS-eng : 640000") dá o bitrate exato de áudio e vídeo
    const bpsMatch = line.match(/^BPS(?:-[^\s:]+)?\s*:\s*(\d+)$/i);
    if (bpsMatch && currentStream) {
      const kbps = Math.round(Number(bpsMatch[1]) / 1000);
      if (Number.isFinite(kbps) && kbps > 0) {
        if (currentStream.type === 'audio' && !currentStream.bitrateKbps) {
          currentStream.bitrateKbps = kbps;
        } else if (currentStream.isMainVideo && video && !video.bitrateKbps) {
          video.bitrateKbps = kbps;
        }
      }
      continue;
    }

    // Títulos de Streams ou Chapters (suporta title, name, chapter_name)
    const metaTitleMatch = line.match(/^(?:title|name|chapter_name)\s*:\s*(.+)$/i);
    if (metaTitleMatch) {
      const parsedTitle = metaTitleMatch[1].trim();
      if (inContainerMetadata && !currentChapter && !currentStream && !mediaTitle) {
        mediaTitle = parsedTitle;
        continue;
      }
      if (currentChapter && !currentChapter.title) {
        currentChapter.title = parsedTitle;
        currentChapter = null;
        continue;
      }
      if (currentStream && !currentStream.title) {
        currentStream.title = parsedTitle;
        const titleLower = parsedTitle.toLowerCase();
        if (titleLower.includes('forced') || titleLower.includes('sign') || titleLower.includes('song') || titleLower.includes('placa')) {
          currentStream.isForced = true;
        }
        continue;
      }
    }
  }

  // Preenche fallback apenas para capítulos que realmente não tinham título no arquivo
  chapters.forEach((c) => {
    if (!c.title || c.title.trim() === '') {
      c.title = `Capítulo ${c.index + 1}`;
    }
  });

  // Normaliza títulos de áudio
  function formatAudioTitle(a: any): string {
    const lang = (a.language || '').toLowerCase();
    const rawTitle = (a.title || '').trim();
    const t = rawTitle.toLowerCase();

    if (lang.includes('chi') || lang.includes('zh') || t.includes('zh-cn') || t.includes('mandar')) {
      return '🇨🇳 Chinês (Mandarim Original)';
    }
    if (lang.includes('jpn') || lang.includes('ja') || t.includes('ja-jp') || t.includes('japon')) {
      return '🇯🇵 Japonês';
    }
    if (lang.includes('por') || lang.includes('pt') || t.includes('pt-br') || t.includes('portug')) {
      return '🇧🇷 Português (Brasil)';
    }
    if (lang.includes('eng') || lang.includes('en') || t.includes('en-us')) {
      return '🇺🇸 Inglês';
    }
    if (t.includes('es-419') || t.includes('latino') || (lang.includes('spa') && !t.includes('es-es'))) {
      return '🇲🇽 Espanhol (Latino)';
    }
    if (t.includes('es-es') || t.includes('castellano') || t.includes('spain')) {
      return '🇪🇸 Espanhol (Espanha)';
    }
    if (lang.includes('fre') || lang.includes('fra') || lang.includes('fr')) return '🇫🇷 Francês';
    if (lang.includes('ger') || lang.includes('deu') || lang.includes('de')) return '🇩🇪 Alemão';
    if (lang.includes('ita') || lang.includes('it')) return '🇮🇹 Italiano';
    if (lang.includes('rus') || lang.includes('ru')) return '🇷🇺 Russo';
    if (lang.includes('kor') || lang.includes('ko')) return '🇰🇷 Coreano';
    if (lang.includes('ara') || lang.includes('ar')) return '🇸🇦 Árabe';
    return rawTitle || (lang !== 'und' ? lang.toUpperCase() : `Áudio #${a.index}`);
  }

  audios.forEach((a) => {
    a.rawTitle = (a.title || '').trim();
    const base = formatAudioTitle(a);
    const detail = extractTrackDetail(a.rawTitle, base);
    a.title = detail ? `${base} · ${detail}` : base;
  });

  // Se ainda restarem faixas de áudio com o mesmo título, desambigua mantendo a ordem original
  const audioGroups = new Map<string, any[]>();
  for (const a of audios) {
    const list = audioGroups.get(a.title) || [];
    list.push(a);
    audioGroups.set(a.title, list);
  }
  for (const list of audioGroups.values()) {
    if (list.length <= 1) continue;
    for (const a of list) {
      if (a.rawTitle && !a.title.includes(a.rawTitle)) {
        a.title = `${a.title} (${a.rawTitle})`;
      }
    }
    const tied = new Map<string, any[]>();
    for (const a of list) {
      const group = tied.get(a.title) || [];
      group.push(a);
      tied.set(a.title, group);
    }
    for (const group of tied.values()) {
      if (group.length <= 1) continue;
      group.forEach((a, idx) => {
        a.title = `${a.title} #${idx + 1}`;
      });
    }
  }

  // Português do Brasil x de Portugal: o arquivo marca as duas como "por" (ex.: Netflix usa só o título,
  // "NF_Portuguese(Brazil)" e "NF_Portuguese"). A que diz Brasil/Portugal explicitamente manda; a sem marca
  // é a outra variante quando a irmã é explícita, e Brasil quando não há nenhuma pista (como sempre foi).
  const isPortuguese = (s: any) => {
    const lang = (s.language || '').toLowerCase();
    const t = (s.title || '').toLowerCase();
    return lang.includes('por') || lang.includes('pt') || t.includes('pt-br') || t.includes('portug');
  };
  const explicitVariant = (s: any): 'br' | 'pt' | null => {
    const t = (s.title || '').toLowerCase();
    const lang = (s.language || '').toLowerCase();
    if (t.includes('pt-pt') || t.includes('portugal') || t.includes('european') || lang.includes('pt-pt')) return 'pt';
    if (t.includes('pt-br') || t.includes('brazil') || t.includes('brasil') || lang.includes('pt-br')) return 'br';
    return null;
  };
  const ptTracks = subtitles.filter(isPortuguese);
  const hasExplicitBr = ptTracks.some((s) => explicitVariant(s) === 'br');
  const hasExplicitPt = ptTracks.some((s) => explicitVariant(s) === 'pt');
  const ptVariantOf = (s: any): 'br' | 'pt' =>
    explicitVariant(s) ?? (hasExplicitBr && !hasExplicitPt ? 'pt' : 'br');
  const variantsPresent = new Set(ptTracks.map(ptVariantOf));
  const bothPtVariants = variantsPresent.size > 1;

  // Normaliza legendas com suporte completo a línguas mundiais
  subtitles.forEach((s) => {
    const lang = (s.language || '').toLowerCase();
    const rawTitle = (s.title || '').trim();
    const t = rawTitle.toLowerCase();
    const isForced = s.isForced || t.includes('forced') || t.includes('sign') || t.includes('song') || t.includes('placa');
    const isCaptions = t.includes('caption') || t.includes('sdh');

    let baseName = '';
    let flag = '';

    if (lang.includes('por') || lang.includes('pt') || t.includes('pt-br') || t.includes('portug')) {
      const variant = ptVariantOf(s);
      // "(Brasil)" só aparece quando o arquivo tem as duas variantes; com uma só, "Português" como antes
      baseName = variant === 'pt' ? 'Português (Portugal)' : bothPtVariants ? 'Português (Brasil)' : 'Português';
      flag = variant === 'pt' ? '🇵🇹 ' : '🇧🇷 ';
    } else if (lang.includes('eng') || lang.includes('en') || t.includes('en-us')) {
      baseName = 'Inglês';
      flag = '🇺🇸 ';
    } else if (t.includes('es-es') || t.includes('castellano') || t.includes('spain') || t.includes('european') || t.includes('europeo') || t.includes('europe')) {
      baseName = 'Espanhol (Espanha)';
      flag = '🇪🇸 ';
    } else if (lang.includes('spa') || lang.includes('es') || t.includes('es-419') || t.includes('latino')) {
      baseName = 'Espanhol (Latino)';
      flag = '🇲🇽 ';
    } else if (lang.includes('fre') || lang.includes('fra') || lang.includes('fr')) {
      baseName = 'Francês';
      flag = '🇫🇷 ';
    } else if (lang.includes('ger') || lang.includes('deu') || lang.includes('de')) {
      baseName = 'Alemão';
      flag = '🇩🇪 ';
    } else if (lang.includes('ita') || lang.includes('it')) {
      baseName = 'Italiano';
      flag = '🇮🇹 ';
    } else if (lang.includes('rus') || lang.includes('ru')) {
      baseName = 'Russo';
      flag = '🇷🇺 ';
    } else if (lang.includes('chi') || lang.includes('zh') || lang.includes('zho')) {
      if (t.includes('hong kong') || t.includes('hk') || t.includes('canton')) {
        baseName = 'Chinês (Hong Kong / Tradicional)';
        flag = '🇭🇰 ';
      } else if (t.includes('mandar') || t.includes('putonghua')) {
        baseName = 'Chinês (Mandarim)';
        flag = '🇨🇳 ';
      } else if (t.includes('trad') || t.includes('hant') || t.includes('taiwan') || t.includes('tw')) {
        baseName = 'Chinês (Tradicional)';
        flag = '🇨🇳 ';
      } else if (t.includes('simp') || t.includes('hans') || t.includes('china')) {
        baseName = 'Chinês (Simplificado)';
        flag = '🇨🇳 ';
      } else {
        baseName = 'Chinês';
        flag = '🇨🇳 ';
      }
    } else if (lang.includes('jpn') || lang.includes('ja')) {
      baseName = 'Japonês';
      flag = '🇯🇵 ';
    } else if (lang.includes('kor') || lang.includes('ko')) {
      baseName = 'Coreano';
      flag = '🇰🇷 ';
    } else if (lang.includes('ara') || lang.includes('ar')) {
      baseName = 'Árabe';
      flag = '🇸🇦 ';
    } else if (lang.includes('hin') || lang.includes('hi')) {
      baseName = 'Hindi';
      flag = '🇮🇳 ';
    } else if (lang.includes('tur') || lang.includes('tr')) {
      baseName = 'Turco';
      flag = '🇹🇷 ';
    } else if (lang.includes('pol') || lang.includes('pl')) {
      baseName = 'Polonês';
      flag = '🇵🇱 ';
    } else if (lang.includes('dut') || lang.includes('nld') || lang.includes('nl')) {
      baseName = 'Holandês';
      flag = '🇳🇱 ';
    } else if (lang.includes('ind') || lang.includes('id')) {
      baseName = 'Indonésio';
      flag = '🇮🇩 ';
    } else if (lang.includes('may') || lang.includes('msa') || lang === 'ms' || t.includes('malay') || t.includes('malaio')) {
      baseName = 'Malaio';
      flag = '🇲🇾 ';
    } else if (lang.includes('swe') || lang.includes('sv')) {
      baseName = 'Sueco';
      flag = '🇸🇪 ';
    } else if (lang.includes('tha') || lang.includes('th')) {
      baseName = 'Tailandês';
      flag = '🇹🇭 ';
    } else if (lang.includes('vie') || lang.includes('vi')) {
      baseName = 'Vietnamita';
      flag = '🇻🇳 ';
    } else if (lang.includes('ukr') || lang.includes('uk')) {
      baseName = 'Ucraniano';
      flag = '🇺🇦 ';
    } else if (lang.includes('cze') || lang.includes('ces') || lang.includes('cs')) {
      baseName = 'Tcheco';
      flag = '🇨🇿 ';
    } else if (lang.includes('hun') || lang.includes('hu')) {
      baseName = 'Húngaro';
      flag = '🇭🇺 ';
    } else if (lang.includes('rum') || lang.includes('ron') || lang.includes('ro')) {
      baseName = 'Romeno';
      flag = '🇷🇴 ';
    } else if (lang.includes('dan') || lang.includes('da')) {
      baseName = 'Dinamarquês';
      flag = '🇩🇰 ';
    } else if (lang.includes('nor') || lang.includes('no')) {
      baseName = 'Norueguês';
      flag = '🇳🇴 ';
    } else if (lang.includes('fin') || lang.includes('fi')) {
      baseName = 'Finlandês';
      flag = '🇫🇮 ';
    } else if (lang.includes('gre') || lang.includes('ell') || lang.includes('el')) {
      baseName = 'Grego';
      flag = '🇬🇷 ';
    } else if (lang.includes('heb') || lang.includes('he')) {
      baseName = 'Hebraico';
      flag = '🇮🇱 ';
    } else {
      baseName = rawTitle || (lang !== 'und' ? lang.toUpperCase() : `Legenda #${s.index}`);
      flag = '💬 ';
    }

    let tag = '';
    if (isCaptions) {
      tag = ' [SDH]';
    } else if (isForced) {
      tag = ' [Forced]';
    } else if (baseName && !baseName.startsWith('Legenda #')) {
      tag = ' [Completo]';
    }

    s.rawTitle = rawTitle;
    s._baseName = baseName;
    s._flag = flag;
    s._tag = tag;
    s.title = `${flag}${baseName}${tag}`;
  });

  // Desambigua legendas que ficaram com o mesmo título (ex.: vários fãs-subs em inglês no mesmo MKV)
  const subGroups = new Map<string, any[]>();
  for (const s of subtitles) {
    const list = subGroups.get(s.title) || [];
    list.push(s);
    subGroups.set(s.title, list);
  }
  for (const list of subGroups.values()) {
    if (list.length <= 1) continue;
    // Primeiro tenta diferenciar pelo título original gravado no MKV
    for (const s of list) {
      const detail = s.rawTitle ? (extractTrackDetail(s.rawTitle, s._baseName) || s.rawTitle) : '';
      if (detail) {
        s.title = `${s._flag}${s._baseName} · ${detail}${s._tag}`;
      }
    }
    // Se ainda restarem nomes idênticos dentro do grupo, numera apenas os empatados
    const tied = new Map<string, any[]>();
    for (const s of list) {
      const group = tied.get(s.title) || [];
      group.push(s);
      tied.set(s.title, group);
    }
    for (const group of tied.values()) {
      if (group.length <= 1) continue;
      group.forEach((s, idx) => {
        s.title = `${s.title} #${idx + 1}`;
      });
    }
  }
  for (const s of subtitles) {
    delete s._baseName;
    delete s._flag;
    delete s._tag;
  }

  // Parsing inteligente do título do arquivo / torrent via @viren070/parse-torrent-title
  const fallbackFilename = extractFilenameFromUrl(targetUrl);
  const rawFileTitle = mediaTitle || fallbackFilename;
  let cleanTitle = rawFileTitle;
  let parsedTorrent: any = null;

  if (rawFileTitle) {
    try {
      parsedTorrent = parseTorrentTitle(rawFileTitle);
      if (parsedTorrent?.title) {
        let formatted = parsedTorrent.title;
        if (parsedTorrent.seasons && parsedTorrent.seasons.length > 0) {
          const s = String(parsedTorrent.seasons[0]).padStart(2, '0');
          const e =
            parsedTorrent.episodes && parsedTorrent.episodes.length > 0
              ? String(parsedTorrent.episodes[0]).padStart(2, '0')
              : '';
          formatted += ` S${s}${e ? 'E' + e : ''}`;
        }
        if (parsedTorrent.episodeTitle) {
          formatted += ` - ${parsedTorrent.episodeTitle}`;
        }
        cleanTitle = formatted;
      }
    } catch (err) {
      console.warn('[ParseTorrentTitle] Falha ao processar título:', err);
    }
  }

  // Parse da Duração Total e bitrate geral: Duration: 00:23:45.67, start: ..., bitrate: 6500 kb/s
  let mediaDuration = 0;
  const durationMatch = stderr.match(/Duration:\s*(\d+):(\d+):([\d.]+)/i);
  if (durationMatch) {
    const h = parseInt(durationMatch[1], 10);
    const m = parseInt(durationMatch[2], 10);
    const s = parseFloat(durationMatch[3]);
    mediaDuration = h * 3600 + m * 60 + s;
  }
  const overallBitrateMatch = stderr.match(/Duration:[^\n]*bitrate:\s*(\d+(?:\.\d+)?)\s*kb\/s/i);
  const overallBitrateKbps = overallBitrateMatch ? Math.round(Number(overallBitrateMatch[1])) : undefined;

  for (const a of audios) delete a.isMainVideo;
  for (const s of subtitles) delete s.isMainVideo;
  for (const f of fonts) delete f.isMainVideo;

  const result = {
    container: /Input #0, (.+?), from/.exec(stderr)?.[1],
    title: cleanTitle,
    rawTitle: rawFileTitle,
    parsedTorrent,
    duration: mediaDuration,
    ...(overallBitrateKbps && overallBitrateKbps > 0 ? { bitrateKbps: overallBitrateKbps } : {}),
    audios,
    subtitles,
    chapters,
    fonts,
    video,
    streamUrl,
  };

  return result;
}
