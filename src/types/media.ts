export type MediaSource = {
  src: string;
  type?: string;
  /** Identidade do vídeo vinda de quem enviou o link (`ih:`/`vh:`): quem só recebe o id opaco a usa no cache. */
  fingerprint?: string;
};

export type Chapter = {
  index?: number;
  startTime: number;
  endTime?: number;
  title: string;
};

// Formatos suportados no pipeline de legendas
export type SubtitleFormat = 'ass' | 'ssa' | 'srt' | 'vtt' | 'unknown';

// Fontes de onde uma legenda pode ser descoberta (v8)
export type SubtitleSourceType = 'stream' | 'addon' | 'sidecar' | 'embedded';

// Ciclo de disponibilidade da legenda (descoberta vs pronta)
export type SubtitleAvailability = 'known' | 'pending' | 'ready' | 'failed';

// SubtitleCandidate (v8): Descoberta desacoplada, validação e ranking de candidatos
export interface SubtitleCandidate {
  id: string;
  language: string;
  format: SubtitleFormat;
  sourceFormat?: SubtitleFormat;
  codec?: string;
  source: SubtitleSourceType;
  url?: string;
  trackId?: number;
  confidence: number; // 0 a 100
  forced: boolean;
  hearingImpaired?: boolean;
  title: string;
  availability: SubtitleAvailability;
  content?: string;
  /** Preenchidos quando `availability === 'failed'` (BITMAP_NOT_SUPPORTED, EXTRACTION_FAILED, HTTP_503…) */
  errorCode?: string;
  errorMessage?: string;
}

// Preferências do usuário para resolução automática de legendas
export interface SubtitlePreferences {
  preferredLanguages: string[]; // Ex: ['pt-br', 'por', 'pt', 'en']
  preferAssForAnime?: boolean;  // Default: true (prioriza estilização/karaoke JASSUB)
  requireSubtitle?: boolean;    // Se true, autoplay aguarda a legenda selecionada
  allowHearingImpaired?: boolean;
  autoSelectForced?: boolean;
}

// PlaybackReadiness (v8): Determina se o player pode reproduzir (vídeo + áudio + legenda obrigatória)
export interface PlaybackReadiness {
  video: boolean;
  audio: boolean;
  selectedSubtitle: {
    enabled: boolean;
    required: boolean;
    ready: boolean;
    failed?: boolean;
    candidateId?: string;
  };
}

// Referências estruturadas de mídia desacopladas
export interface AudioTrackRef {
  id: string;
  index: number;
  label: string;
  language?: string;
  codec?: string;
  channels?: string;
  bitrateKbps?: number;
  isDefault?: boolean;
}

export interface SubtitleTrackRef {
  id: string;
  index: number;
  label: string;
  language: string;
  codec?: string;
  format: SubtitleFormat;
  isForced?: boolean;
  isDefault?: boolean;
}

export interface SubtitleSourceRef {
  id: string;
  url: string;
  language: string;
  format: SubtitleFormat;
  title?: string;
  source: SubtitleSourceType;
}

export interface EmbeddedFontRef {
  index: number;
  filename: string;
  mimetype?: string;
  codec?: string;
  url?: string;
}

// Objeto de mídia resolvido completo (v8)
/** O vídeo principal do arquivo, como o servidor o leu (ver `parseVideoLine` no servidor). */
export interface VideoInfo {
  codec: string;
  profile: string;
  pixFmt: string;
  width: number;
  height: number;
  fps?: number;
  bitrateKbps?: number;
}

export interface ResolvedMediaRef {
  mediaUrl: string;
  title: string;
  rawTitle?: string;
  filename?: string;
  container?: string;
  duration?: number;
  bitrateKbps?: number;
  size?: number;
  infoHash?: string;
  fileIndex?: number;
  videoHash?: string;
  /** Identidade lógica da mídia (estável entre tokens/URLs efêmeras). Gerada uma vez por `buildMediaFingerprint`. */
  mediaFingerprint?: string;
  audioTracks: AudioTrackRef[];
  subtitleTracks: SubtitleTrackRef[];
  externalSubtitleSources?: SubtitleSourceRef[];
  chapters?: Chapter[];
  parsedTorrent?: any;
  transport?: 'direct' | 'remux' | 'proxy';
  fonts?: EmbeddedFontRef[];
  video?: VideoInfo | null;
}

export type SubtitleTrack = {
  id?: string;
  src: string;
  label: string;
  language: string;
  type: 'ass' | 'ssa' | 'vtt';
  codec?: string;
  unsupported?: boolean;
  default?: boolean;
  isForced?: boolean;
  index?: number;
  content?: string;
  candidate?: SubtitleCandidate;
};

export type SubtitlePreparationStage = 'idle' | 'queued' | 'extracting' | 'waiting_cdn' | 'converting' | 'loading_fonts' | 'initializing_renderer' | 'ready' | 'failed';

export interface SubtitlePreparationStatus {
  stage: SubtitlePreparationStage;
  updatedAt: number;
  retryAt?: number;
  errorCode?: string;
}

export type AudioTrackOption = {
  id: string;
  index?: number;
  label: string;
  language?: string;
  codec?: string;
  channels?: string;
  bitrateKbps?: number;
  isDefault?: boolean;
};

export type LogLevel = 'info' | 'action' | 'warn' | 'error' | 'setting';

export type LogEntry = {
  id: string;
  timestamp: string;
  level: LogLevel;
  message: string;
  data?: unknown;
};

/** Identidade no catálogo, independente da fonte de reprodução. */
export interface CatalogPlaybackRef {
  type: string;
  id: string;
  name: string;
  episode?: { videoId: string; season: number; episode: number };
}

export type MediaPayload = {
  url: string;
  mimeType?: string;
  title?: string;
  catalogTitle?: string;
  catalog?: CatalogPlaybackRef;
  subtitles?: SubtitleTrack[];
  chapters?: Chapter[];
  audioTracks?: AudioTrackOption[];
  isMkv?: boolean;
  fingerprint?: string;
};

export type PlayerPreset = {
  id: string;
  name: string;
  description: string;
  badge: string;
  payload: MediaPayload;
};

/** Contexto da série quando a sala ou player inicia a partir de um episódio do catálogo. */
export interface CatalogSeriesContext {
  seriesId: string;
  seriesTitle: string;
  seriesType: string;
  /** Capa da série (para o "continuar assistindo"). */
  seriesPoster?: string;
  currentEpisodeId: string;
  /** Hash local da edição do episódio que está tocando. */
  releaseProfile?: string;
  season: number;
  episode: number;
  episodes: Array<{
    id: string;
    season: number;
    episode: number;
    title: string;
    overview?: string;
    thumbnail?: string;
    released?: string;
  }>;
}
