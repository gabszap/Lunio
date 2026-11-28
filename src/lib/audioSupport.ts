/**
 * O navegador não decodifica faixas de áudio como Dolby Digital (AC-3), DD+ (E-AC-3), DTS ou TrueHD em `<video>`:
 * o vídeo abre e toca mudo, sem erro. Aqui perguntamos ao navegador se o codec da faixa toca nativamente; quando não
 * toca, o player aciona automaticamente o HLS compartilhado (ou o remux fMP4) com vídeo copiado e áudio em AAC.
 */

export interface AudioSupport {
  /** Nome normalizado do codec no FFmpeg (ex.: "ac3", "eac3", "dts", "aac"). */
  codec: string;
  /** Nome legível para logs (ex.: "Dolby Digital (AC-3)"). */
  label: string;
  /** `false`: navegador não decodifica; `true`: toca nativo; `null`: desconhecido (não forçar conversão). */
  supported: boolean | null;
}

export interface AudioSupportEnv {
  canPlayType: (contentType: string) => string;
}

const LABELS: Record<string, string> = {
  aac: 'AAC',
  ac3: 'Dolby Digital (AC-3)',
  eac3: 'Dolby Digital Plus (E-AC-3)',
  dts: 'DTS',
  dca: 'DTS',
  truehd: 'Dolby TrueHD',
  mlp: 'MLP',
  ac4: 'Dolby AC-4',
  opus: 'Opus',
  vorbis: 'Vorbis',
  mp3: 'MP3',
  mp2: 'MP2',
  flac: 'FLAC',
  alac: 'ALAC',
  pcm_bluray: 'PCM (Blu-ray)',
  pcm_dvd: 'PCM (DVD)',
  wmav1: 'WMA',
  wmav2: 'WMA',
  wmapro: 'WMA Pro',
  wmalossless: 'WMA Lossless',
};

/** Codecs que nenhum navegador decodifica em `<video>` (sempre precisam de conversão para AAC). */
const NEVER_NATIVE_CODECS = new Set([
  'dts',
  'dca',
  'truehd',
  'mlp',
  'ac4',
  'pcm_bluray',
  'pcm_dvd',
  'wmav1',
  'wmav2',
  'wmapro',
  'wmalossless',
  'mp2',
]);

/** MIME(s) para testar suporte no navegador via `canPlayType` (basta um responder diferente de ""). */
const CODEC_CONTENT_TYPES: Record<string, readonly string[]> = {
  ac3: ['audio/mp4; codecs="ac-3"'],
  eac3: ['audio/mp4; codecs="ec-3"'],
  alac: ['audio/mp4; codecs="alac"'],
  aac: ['audio/mp4; codecs="mp4a.40.2"'],
  opus: ['audio/webm; codecs="opus"', 'audio/mp4; codecs="opus"'],
  mp3: ['audio/mpeg'],
  vorbis: ['audio/ogg; codecs="vorbis"', 'audio/webm; codecs="vorbis"'],
  flac: ['audio/flac', 'audio/mp4; codecs="flac"'],
};

let probeEl: HTMLVideoElement | null = null;

function browserEnv(): AudioSupportEnv | null {
  if (typeof document === 'undefined') return null;
  try {
    probeEl ??= document.createElement('video');
    return { canPlayType: (ct) => probeEl!.canPlayType(ct) };
  } catch {
    return null;
  }
}

/** Extrai o identificador base do codec vindo do FFmpeg (ex.: "ac3 (ac-3 / 0x332D6361)" -> "ac3"). */
export function normalizeAudioCodec(raw: string | undefined | null): string {
  if (!raw) return '';
  return raw.trim().toLowerCase().split(/[\s(/]/)[0] || '';
}

export function audioCodecLabel(raw: string | undefined | null): string {
  const codec = normalizeAudioCodec(raw);
  if (!codec) return '';
  if (LABELS[codec]) return LABELS[codec];
  if (codec.startsWith('pcm_')) return 'PCM';
  return codec.toUpperCase();
}

/** O navegador decodifica o áudio desta faixa? */
export function checkAudioSupport(rawCodec: string | undefined | null, env?: AudioSupportEnv): AudioSupport {
  const codec = normalizeAudioCodec(rawCodec);
  const label = audioCodecLabel(rawCodec);
  if (!codec) return { codec: '', label: '', supported: null };

  if (NEVER_NATIVE_CODECS.has(codec)) {
    return { codec, label, supported: false };
  }

  const contentTypes = CODEC_CONTENT_TYPES[codec];
  if (!contentTypes) {
    return { codec, label, supported: null };
  }

  const resolvedEnv = env ?? browserEnv();
  if (!resolvedEnv) {
    return { codec, label, supported: null };
  }

  const supported = contentTypes.some((ct) => resolvedEnv.canPlayType(ct) !== '');
  return { codec, label, supported };
}
