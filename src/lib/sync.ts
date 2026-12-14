import { discordManager } from './discord';
import { clearRoomToken, getSavedRoomToken, setRoomToken } from './access';
import { logger } from './logger';
import { t } from './/i18n';
import { readRoomFromUrl, setRoomInUrl } from './roomCode';
import { ServerClock } from './serverClock';
import { decideDrift, type DriftCorrectionResult } from './playbackDrift';
import { syncDiagnostics } from './syncDiagnostics';
import type { ScreenSignals } from './screen/signals';
import type { ScreenKeyMaterial } from './screen/wire';
import type { RoomScreen, ScreenQualityId } from '../types/screen';
import type {
  ClientMessage,
  ServerMessage,
  RoomState,
  RoomMember,
  RoomMedia,
  RoomMediaInput,
  RoomVisibility,
  RoomInitialSettings,
  ChatMessage,
  MemberPlaybackState,
  BannedMember,
  PlaylistAddResult,
  PlaylistItem,
} from '../types/sync';

export type { DriftCorrectionResult } from './playbackDrift';

export type SyncStateListener = (state: RoomState | null) => void;
export type PlaybackSyncListener = (
  action: 'play' | 'pause' | 'seek' | 'rate',
  position: number,
  rate: number,
  triggeredBy: string,
  username: string
) => void;
export type MediaSyncListener = (
  media: RoomMedia | null,
  generation: number,
  triggeredBy: string,
  username: string
) => void;
export type ChatListener = (message: ChatMessage) => void;
export type ErrorListener = (message: string, code?: string) => void;
export type SkipVoteListener = (skip: import('../types/sync').SkipVoteState | null) => void;
export type SkipPassedListener = (start: number, target: number) => void;

/** Quantas chaves da transmissão de tela o cliente guarda (a rotação troca a chave; quadros em voo ainda usam a anterior). */
const SCREEN_KEYS_KEPT = 4;
const PLAYLIST_ACK_TIMEOUT = 8_000;
type PlaylistAddItem = Pick<PlaylistItem, 'url' | 'title' | 'mimeType' | 'fingerprint' | 'catalogEpisode'>;
type PlaylistConfirmation = PlaylistAddResult | { status: 'unconfirmed' };

class SyncManager implements ScreenSignals {
  private ws: WebSocket | null = null;
  /** Chaves da transmissão de tela recebidas da sala, em ordem de época. Só na memória; somem com a transmissão. */
  private screenKeys: ScreenKeyMaterial[] = [];
  private screenCapture: { id: string; roomId: string; active: boolean } | null = null;
  private screenListeners = new Set<(screen: RoomScreen | null) => void>();
  private screenKeyListeners = new Set<(key: ScreenKeyMaterial) => void>();
  private screenRotateListeners = new Set<() => void>();
  /** Quem está assistindo à transmissão (só o Host da transmissão recebe do servidor). */
  private screenViewers: Array<{ id: string; username: string }> = [];
  private screenViewersListeners = new Set<(viewers: Array<{ id: string; username: string }>) => void>();
  private currentRoomId: string = '';
  private currentRoomPassword: string | undefined = undefined;
  private pendingInitialSettings: RoomInitialSettings | undefined = undefined;
  private roomState: RoomState | null = null;
  private confirmedPlayback: { generation: number } | null = null;
  private pendingMediaClear: number | null = null;
  private playlistAddSequence = 0;
  private pendingPlaylistAdds = new Map<string, (result: PlaylistConfirmation) => void>();
  /** Votação para pular o capítulo atual (null = nenhuma). Vem do servidor. */
  private skipVote: import('../types/sync').SkipVoteState | null = null;
  private skipVoteListeners = new Set<SkipVoteListener>();
  private skipPassedListeners = new Set<SkipPassedListener>();
  private isConnecting: boolean = false;
  private isConnected: boolean = false;
  private reconnectAttempts: number = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private heartbeatInterval: NodeJS.Timeout | null = null;
  private heartbeatBurst: NodeJS.Timeout[] = [];
  /** Hora do servidor, medida pelo heartbeat: as posições da sala vêm carimbadas com ela. */
  private clock = new ServerClock();
  /** Heartbeats no ar: `clientTime` enviado -> leitura monotônica do envio. */
  private pendingBeats = new Map<number, number>();
  private messageQueue: ClientMessage[] = [];

  // Previne loop de eco quando comandos remotos são aplicados localmente
  public isApplyingRemoteUpdate: boolean = false;

  // Usuário local
  private user: { id: string; username: string; avatarUrl?: string; platform?: 'discord' | 'web' };

  // Listeners
  private stateListeners = new Set<SyncStateListener>();
  private playbackListeners = new Set<PlaybackSyncListener>();
  private mediaListeners = new Set<MediaSyncListener>();
  private chatListeners = new Set<ChatListener>();
  private errorListeners = new Set<ErrorListener>();
  private requestPlayListeners = new Set<(item: PlaylistItem) => void>();
  private chatHistory: ChatMessage[] = [];
  private getCurrentTimeCallback: (() => number) | null = null;

  public registerTimeGetter(fn: () => number) {
    this.getCurrentTimeCallback = fn;
  }

  constructor() {
    this.user = this.resolveLocalUser();

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.hidden || !this.currentRoomId) return;
        // No celular o temporizador de reconexão pode ficar suspenso junto com a guia.
        if (this.reconnectTimer) {
          this.connect(this.currentRoomId);
        } else if (this.heartbeatInterval) {
          this.sendHeartbeat();
        }
      });
    }
  }

  /**
   * ID do usuário neste navegador: persistente (localStorage), então abrir o link da sala em outra aba ou janela mantém a
   * mesma identidade (um ban não é contornado com aba nova). Duas abas abertas ao mesmo tempo são distinguidas pelo servidor
   * (sufixo `_tab####`), e o ID persistente nunca é sobrescrito por esse sufixo.
   */
  private resolvePersistentId(): string {
    const KEY = 'lunio_user_id';
    try {
      const saved = localStorage.getItem(KEY);
      if (saved && /^usr_[\w-]{8,64}$/.test(saved)) return saved;
    } catch {}
    const bytes = new Uint8Array(12);
    crypto.getRandomValues(bytes);
    const id = `usr_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
    try {
      localStorage.setItem(KEY, id);
    } catch {}
    return id;
  }

  private resolveLocalUser(): { id: string; username: string; avatarUrl?: string } {
    let savedUsername = '';
    let savedAvatarUrl: string | undefined;

    try {
      const saved = sessionStorage.getItem('lunio_watchparty_user');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed.username && !parsed.username.startsWith('Espectador #') && parsed.username !== 'Usuário Local') {
          savedUsername = parsed.username;
        }
        savedAvatarUrl = parsed.avatarUrl;
      }
    } catch {}

    const randomSuffix = Math.floor(1000 + Math.random() * 9000);
    const userId = this.resolvePersistentId();
    const username = savedUsername || `Espectador #${randomSuffix}`;

    const isDiscord = discordManager.getState().isEmbedded;
    const user: { id: string; username: string; avatarUrl?: string; platform: 'discord' | 'web' } = {
      id: userId,
      username,
      avatarUrl: savedAvatarUrl,
      platform: isDiscord ? 'discord' : 'web',
    };

    try {
      sessionStorage.setItem('lunio_watchparty_user', JSON.stringify(user));
    } catch {}

    return user;
  }

  public hasCustomUsername(): boolean {
    try {
      return sessionStorage.getItem('lunio_has_custom_user') === 'true';
    } catch {
      return false;
    }
  }

  public setUserProfile(username: string, avatarUrl?: string) {
    const cleanName = username.trim().slice(0, 32);
    if (!cleanName) return;

    this.user = {
      ...this.user,
      username: cleanName,
      avatarUrl: avatarUrl !== undefined ? avatarUrl : this.user.avatarUrl,
    };
    try {
      sessionStorage.setItem('lunio_watchparty_user', JSON.stringify(this.user));
      sessionStorage.setItem('lunio_has_custom_user', 'true');
    } catch {}

    // Notifica o servidor imediatamente da mudança de nome
    if (this.isConnected) {
      this.send({
        type: 'user:update',
        username: cleanName,
        avatarUrl: this.user.avatarUrl,
      });
    }
    this.notifyState();
  }

  public getUser() {
    return this.user;
  }

  public getRoomState(): RoomState | null {
    return this.roomState;
  }

  /** A identidade muda após confirmar uma reconexão ou receber a timeline de outra geração. */
  public getConfirmedPlayback(sourceUrl: string): Readonly<{ generation: number }> | null {
    const media = this.roomState?.media;
    if (this.roomState?.roomId !== this.currentRoomId || !media || media.url !== sourceUrl) return null;
    return this.confirmedPlayback?.generation === media.generation ? this.confirmedPlayback : null;
  }

  public getRoomId(): string {
    return this.currentRoomId;
  }

  public getChatHistory(): ChatMessage[] {
    return [...this.chatHistory];
  }

  public isRoomHost(): boolean {
    if (!this.currentRoomId || !this.roomState) return true; // Standalone isolado opera como Host próprio
    return this.roomState.hostId === this.user.id;
  }

  public canAutoAdvanceQueue(roomId: string, generation: number): boolean {
    return this.isConnected && this.currentRoomId === roomId && this.isRoomHost() && this.roomState?.roomId === roomId &&
      this.roomState.media?.generation === generation && this.confirmedPlayback?.generation === generation &&
      this.pendingMediaClear !== generation;
  }

  public getStatus(): { isConnected: boolean; isConnecting: boolean; reconnecting: boolean; isHost: boolean; membersCount: number; roomId: string } {
    return {
      isConnected: this.isConnected,
      isConnecting: this.isConnecting,
      // Estava na sala e a conexão caiu (restart do servidor, rede): tentando voltar. 999 = encerrada de propósito (kick/ban)
      reconnecting: !this.isConnected && !!this.currentRoomId && this.reconnectAttempts > 0 && this.reconnectAttempts < 999,
      isHost: this.isRoomHost(),
      membersCount: this.roomState?.members?.length || 1,
      roomId: this.currentRoomId,
    };
  }

  /**
   * Conecta ao servidor WebSocket da Watch Party
   */
  public connect(customRoomId?: string, password?: string, initialSettings?: RoomInitialSettings) {
    const switching = Boolean(customRoomId && this.currentRoomId && customRoomId !== this.currentRoomId);
    if (password !== undefined) this.currentRoomPassword = password || undefined;
    else if (switching) this.currentRoomPassword = undefined;

    if (initialSettings !== undefined) this.pendingInitialSettings = initialSettings;
    else if (switching) this.pendingInitialSettings = undefined;

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      if (customRoomId && (customRoomId !== this.currentRoomId || password !== undefined || initialSettings !== undefined)) {
        this.joinRoom(customRoomId, password, initialSettings);
      }
      return;
    }
    if (this.ws && this.ws.readyState === WebSocket.CONNECTING) {
      // A conexão ainda está abrindo: apenas atualiza o alvo que `ws.onopen` enviará (evita recursão com joinRoom)
      if (customRoomId) this.currentRoomId = customRoomId;
      return;
    }

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    // Detecta sala: Discord Voice Channel se disponível, rota /room/:code (ou ?room= legado) ou customRoomId
    const discordState = discordManager.getState();
    const queryRoom = readRoomFromUrl();

    // Se estiver no Discord e o canal de voz ainda não estiver resolvido pelo SDK, aguarda a resolução
    if (discordState.isEmbedded && !discordState.channelId && !customRoomId) {
      logger.info('[Sala] Discord: aguardando o canal de voz…');
      this.isConnecting = false;
      return;
    }

    if (customRoomId) {
      this.currentRoomId = customRoomId;
    } else if (queryRoom) {
      this.currentRoomId = queryRoom;
    } else if (discordState.isEmbedded && discordState.channelId) {
      this.currentRoomId = `discord_${discordState.channelId}`;
    } else {
      // Sem sala definida: não conecta automaticamente. Opera em Modo Solo desconectado.
      logger.info('[Sala] Sem sala: assistindo sozinho');
      this.currentRoomId = '';
      this.pendingInitialSettings = undefined;
      this.isConnected = false;
      this.isConnecting = false;
      this.notifyState();
      return;
    }

    this.isConnecting = true;

    // Se no Discord e autenticado, atualiza perfil com dados reais do Discord
    if (discordState.isEmbedded && discordState.user) {
      this.setUserProfile(
        discordState.user.globalName || discordState.user.username,
        discordState.user.avatarUrl
      );
    }

    // Monta URL de WebSocket
    const isHttps = window.location.protocol === 'https:';
    const wsProto = isHttps ? 'wss:' : 'ws:';
    const host = window.location.host;

    // Em Discord Activity, o proxy roteia via /.proxy/api/ws
    const wsPath = discordState.isEmbedded ? '/.proxy/api/ws' : '/api/ws';
    const wsUrl = `${wsProto}//${host}${wsPath}`;

    logger.info(`[Sala] Conectando à sala ${this.currentRoomId}…`);

    try {
      this.ws = new WebSocket(wsUrl);

      this.ws.onopen = () => {
        logger.info('[Sala] Conectado');
        this.isConnected = true;
        this.isConnecting = false;
        this.reconnectAttempts = 0;
        this.clock.reset();
        this.pendingBeats.clear();

        this.sendRoomJoin(this.currentRoomId);

        // Envia quaisquer mensagens pendentes na fila (ex: emitMedia antes da conexão abrir)
        while (this.messageQueue.length > 0) {
          const pending = this.messageQueue.shift()!;
          this.send(pending);
        }
      };

      this.ws.onmessage = (event) => {
        this.handleMessage(event.data);
      };

      this.ws.onclose = (event: any) => {
        if (event && (event.code === 4001 || event.code === 4002)) {
          logger.info(`[Sala] Conexão encerrada pelo servidor (código ${event.code})`);
          this.leaveRoom();
          if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
          }
          this.reconnectAttempts = 999;
          const msg = event.code === 4002 ? t('Você foi banido desta sala pelo Host.') : t('Você foi expulso da sala pelo Host.');
          for (const listener of this.errorListeners) {
            listener(msg, event.code === 4002 ? 'banned' : 'kicked');
          }
          return;
        }
        this.handleDisconnect(event);
      };

      this.ws.onerror = (err) => {
        logger.warn('[Sala] Erro na conexão:', err);
      };
    } catch (e: any) {
      logger.error('[Sala] Não deu pra abrir a conexão:', e);
      this.handleDisconnect();
    }
  }

  public syncWithDiscord(discordState: import('./discord').DiscordContextState) {
    const queryRoom = readRoomFromUrl();

    if (discordState.user) {
      this.setUserProfile(
        discordState.user.globalName || discordState.user.username,
        discordState.user.avatarUrl
      );
    }

    if (discordState.isEmbedded && discordState.channelId) {
      // Prioriza a sala informada na URL (?room=...) ou usa o canal de voz do Discord
      const targetRoom = queryRoom || `discord_${discordState.channelId}`;
      if (!this.isConnected && !this.isConnecting) {
        this.connect(targetRoom);
      } else if (this.currentRoomId !== targetRoom && !queryRoom) {
        logger.info(`[Sala] Usando o canal de voz do Discord: ${targetRoom}`);
        this.joinRoom(targetRoom);
      }
    }
  }

  private handleDisconnect(event?: any) {
    this.cancelPlaylistAdds();
    this.isConnected = false;
    this.isConnecting = false;
    this.stopHeartbeat();
    this.confirmedPlayback = null;
    this.pendingMediaClear = null;
    syncDiagnostics?.resetConnection();

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    if (event && (event.code === 4001 || event.code === 4002)) {
      this.reconnectAttempts = 999;
      return;
    }

    // Se o usuário não está em nenhuma sala (Modo Solo ou saiu voluntariamente), não tenta reconectar
    if (!this.currentRoomId) {
      return;
    }

    // Reconexão com backoff exponencial (máx 15s)
    const delay = Math.min(15000, 1000 * Math.pow(1.5, this.reconnectAttempts));
    this.reconnectAttempts++;
    this.notifyState(); // a UI mostra o aviso de reconexão

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      logger.info(`[Sala] Reconectando (tentativa ${this.reconnectAttempts})…`);
      this.connect(this.currentRoomId);
    }, delay);
  }

  private sendHeartbeat() {
    if (!this.isConnected || !this.roomState || this.ws?.readyState !== WebSocket.OPEN) return;
    const curTime = this.getCurrentTimeCallback ? this.getCurrentTimeCallback() : 0;
    // O `clientTime` é a chave da resposta: duas batidas no mesmo milissegundo não podem repeti-lo
    let clientTime = Date.now();
    while (this.pendingBeats.has(clientTime)) clientTime++;
    const sentAt = performance.now();
    this.pendingBeats.set(clientTime, sentAt);
    for (const [key, at] of this.pendingBeats) if (sentAt - at > 30_000) this.pendingBeats.delete(key);
    this.send({
      type: 'client:heartbeat',
      clientTime,
      currentTime: Math.max(0, curTime),
      rtt: this.clock.synced ? Math.round(this.clock.rtt) : undefined,
    });
  }

  private startHeartbeat() {
    this.stopHeartbeat();
    // Logo ao entrar: algumas batidas seguidas dão a hora do servidor antes de a primeira posição ser usada
    this.sendHeartbeat();
    this.heartbeatBurst = [300, 800, 1600].map((ms) => setTimeout(() => this.sendHeartbeat(), ms));
    this.heartbeatInterval = setInterval(() => this.sendHeartbeat(), 5000);
  }

  private stopHeartbeat() {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
    for (const timer of this.heartbeatBurst) clearTimeout(timer);
    this.heartbeatBurst = [];
  }

  public joinRoom(roomId: string, password?: string, initialSettings?: RoomInitialSettings) {
    const switching = Boolean(this.currentRoomId && this.currentRoomId !== roomId);
    if (switching) this.cancelPlaylistAdds();
    this.confirmedPlayback = null;
    this.currentRoomId = roomId;
    if (password !== undefined) this.currentRoomPassword = password || undefined;
    else if (switching) this.currentRoomPassword = undefined;

    if (initialSettings !== undefined) this.pendingInitialSettings = initialSettings;
    else if (switching) this.pendingInitialSettings = undefined;

    if (this.isConnected && this.ws?.readyState === WebSocket.OPEN) {
      this.sendRoomJoin(roomId);
    } else {
      this.connect(roomId, this.currentRoomPassword, this.pendingInitialSettings);
    }
  }

  private sendRoomJoin(roomId: string) {
    const pendingSettings = this.pendingInitialSettings;
    this.pendingInitialSettings = undefined;
    if (this.screenCapture && this.screenCapture.roomId !== roomId) this.screenCapture = null;
    const resumeScreenCaptureId = this.screenCapture?.active ? this.screenCapture.id : undefined;
    this.send({
      type: 'room:join',
      roomId,
      password: this.currentRoomPassword,
      accessToken: getSavedRoomToken(roomId),
      ...(pendingSettings ? { initialSettings: pendingSettings } : {}),
      ...(resumeScreenCaptureId ? { resumeScreenCaptureId } : {}),
      user: this.user,
    });
  }

  public leaveRoom() {
    this.cancelPlaylistAdds();
    this.screenCapture = null;
    const prevRoomId = this.currentRoomId || this.roomState?.roomId;
    if (this.isConnected) {
      this.send({ type: 'room:leave' });
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {}
      this.ws = null;
    }
    this.isConnected = false;
    this.isConnecting = false;
    this.currentRoomId = '';
    this.currentRoomPassword = undefined;
    this.pendingInitialSettings = undefined;
    const hadScreen = Boolean(this.roomState?.screen);
    this.roomState = null;
    this.confirmedPlayback = null;
    this.pendingMediaClear = null;
    syncDiagnostics?.resetConnection();
    syncDiagnostics?.resetMedia();
    this.screenKeys = [];
    this.screenViewers = [];
    if (hadScreen) this.notifyScreen(null);
    this.setSkipVote(null);
    this.chatHistory = [];
    clearRoomToken(prevRoomId);
    this.stopHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    try {
      setRoomInUrl(null);
    } catch {}

    logger.info('[Sala] Você saiu da sala');
    this.notifyState();
  }

  private send(msg: ClientMessage): boolean {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify(msg));
        return true;
      } catch (err) {
        logger.warn('[Sala] Erro ao enviar para o servidor:', err);
      }
    } else if (this.isConnecting || (this.ws && this.ws.readyState === WebSocket.CONNECTING)) {
      this.messageQueue.push(msg);
    }
    return false;
  }

  private handleMessage(rawData: any) {
    let msg: ServerMessage;
    try {
      msg = JSON.parse(rawData);
    } catch {
      return;
    }

    switch (msg.type) {
      case 'room:state': {
        this.pendingInitialSettings = undefined;
        if (msg.accessToken) setRoomToken(msg.state.roomId, msg.accessToken);
        if (msg.assignedUserId && this.user.id !== msg.assignedUserId) {
          this.user = {
            ...this.user,
            id: msg.assignedUserId,
          };
          try {
            sessionStorage.setItem('lunio_watchparty_user', JSON.stringify(this.user));
          } catch {}
        }
        const prevRoomId = this.roomState?.roomId;
        const switchedRoom = Boolean(prevRoomId && prevRoomId !== msg.state.roomId);
        if (switchedRoom) {
          this.chatHistory = [];
          this.setSkipVote(null);
          this.screenKeys = [];
          this.screenViewers = [];
        }
        const prevMedia = switchedRoom ? null : this.roomState?.media;
        const prevScreen = this.roomState?.screen ?? null;
        const isFirstState = !this.roomState || switchedRoom;
        if (this.roomState?.roomId !== msg.state.roomId || prevMedia?.generation !== msg.state.media?.generation) {
          syncDiagnostics?.resetMedia();
        }
        const generation = msg.state.media?.generation;
        if (switchedRoom || generation !== this.pendingMediaClear || msg.state.hostId !== this.user.id) {
          this.pendingMediaClear = null;
        }
        if (generation === undefined) {
          this.confirmedPlayback = null;
        } else if (this.roomState?.roomId !== msg.state.roomId || this.confirmedPlayback?.generation !== generation) {
          this.confirmedPlayback = { generation };
        }
        this.currentRoomId = msg.state.roomId;
        this.roomState = msg.state;
        if (!this.heartbeatInterval) this.startHeartbeat();
        syncDiagnostics?.markTimeline();
        this.afterScreenChange(prevScreen, msg.state.screen ?? null);
        if (isFirstState) {
          const host = msg.state.members.find((m) => m.isHost);
          logger.info(
            `[Sala] Na sala ${msg.state.roomId}: ${msg.state.members.length} ${msg.state.members.length === 1 ? 'pessoa' : 'pessoas'}, Host: ${host?.username || '—'}${
              host?.id === this.user.id ? ' (você)' : ''
            }`
          );
        }

        if (prevMedia && !msg.state.media) {
          for (const listener of this.mediaListeners) {
            listener(null, prevMedia.generation, msg.state.hostId, 'Host');
          }
        } else if (msg.state.media && !this.isRoomHost()) {
          const isNewMedia = !prevMedia || prevMedia.url !== msg.state.media.url || prevMedia.generation !== msg.state.media.generation;
          if (isNewMedia) {
            logger.info(`[Sala] Vídeo da sala: "${msg.state.media.title}"`);
            for (const listener of this.mediaListeners) {
              listener(msg.state.media, msg.state.media.generation, msg.state.hostId, 'Host');
            }
          }
        }

        this.notifyState();
        break;
      }

      case 'playback:sync': {
        if (!this.roomState) return;
        this.roomState.playback = msg.playback;
        syncDiagnostics?.markTimeline();

        // Notifica listeners para aplicar no player local (se não foi o próprio disparador)
        if (msg.triggeredBy !== this.user.id) {
          const verb: Record<string, string> = { play: 'deu play', pause: 'pausou', seek: 'pulou para', rate: 'mudou a velocidade para' };
          logger.info(
            `[Sala] ${msg.username} ${verb[msg.action] || msg.action} ${
              msg.action === 'rate' ? `${msg.playback.rate}x` : `em ${formatClock(msg.playback.position)}`
            }`
          );
          this.isApplyingRemoteUpdate = true;
          for (const listener of this.playbackListeners) {
            listener(
              msg.action,
              msg.playback.position,
              msg.playback.rate,
              msg.triggeredBy,
              msg.username
            );
          }
          setTimeout(() => {
            this.isApplyingRemoteUpdate = false;
          }, 300);
        }
        this.notifyState();
        break;
      }

      case 'media:sync': {
        if (!this.roomState || msg.generation <= (this.roomState.media?.generation ?? 0)) return;
        syncDiagnostics?.resetMedia();
        this.roomState.media = msg.media;

        if (msg.triggeredBy !== this.user.id) {
          logger.info(`[Sala] ${msg.username} carregou "${msg.media.title}"`);
          this.isApplyingRemoteUpdate = true;
          for (const listener of this.mediaListeners) {
            listener(msg.media, msg.generation, msg.triggeredBy, msg.username);
          }
          setTimeout(() => {
            this.isApplyingRemoteUpdate = false;
          }, 500);
        }
        this.notifyState();
        break;
      }

      case 'playlist:update': {
        if (!this.roomState) return;
        this.roomState.playlist = msg.playlist;
        this.notifyState();
        break;
      }

      case 'playlist:add:result': {
        this.pendingPlaylistAdds.get(msg.requestId)?.(msg.result);
        break;
      }

      case 'requests:update': {
        if (!this.roomState) return;
        this.roomState.requests = msg.requests;
        this.notifyState();
        break;
      }

      case 'request:play': {
        for (const listener of [...this.requestPlayListeners]) listener(msg.item);
        break;
      }

      case 'members:update': {
        if (!this.roomState) return;
        this.roomState.members = msg.members;
        this.roomState.hostId = msg.hostId;
        this.notifyState();
        break;
      }

      case 'screen:state': {
        if (!this.roomState) return;
        const prev = this.roomState.screen ?? null;
        this.roomState.screen = msg.screen;
        this.afterScreenChange(prev, msg.screen);
        this.notifyState();
        break;
      }

      case 'screen:key': {
        this.storeScreenKey(msg.epoch, msg.key);
        break;
      }

      case 'screen:rotate_key': {
        for (const listener of [...this.screenRotateListeners]) listener();
        break;
      }

      case 'screen:viewers': {
        if (!Array.isArray(msg.viewers)) return;
        this.setScreenViewers(
          msg.viewers.filter((v): v is { id: string; username: string } => Boolean(v) && typeof v.id === 'string' && typeof v.username === 'string'),
        );
        break;
      }

      case 'room:bans_update': {
        if (this.roomState) {
          this.roomState.bannedMembers = msg.bannedMembers;
        }
        this.notifyState();
        break;
      }

      case 'skip:votes': {
        this.setSkipVote(msg.skip);
        break;
      }

      case 'skip:passed': {
        // Só o Host recebe: o player dele faz o seek e a sala inteira o segue
        for (const listener of this.skipPassedListeners) listener(msg.start, msg.target);
        break;
      }

      case 'chat:message': {
        // Evita duplicatas consecutivas de mensagens do sistema
        const lastMsg = this.chatHistory[this.chatHistory.length - 1];
        if (
          msg.message.isSystem &&
          lastMsg &&
          lastMsg.isSystem &&
          lastMsg.text === msg.message.text &&
          Math.abs(msg.message.timestamp - lastMsg.timestamp) < 4000
        ) {
          break;
        }

        // De-duplicação por ID
        if (this.chatHistory.some((m) => m.id === msg.message.id)) {
          break;
        }

        this.chatHistory.push(msg.message);

        if (this.chatHistory.length > 100) this.chatHistory.shift();
        for (const listener of this.chatListeners) {
          listener(msg.message);
        }
        break;
      }

      case 'server:heartbeat_ack': {
        const sentAt = this.pendingBeats.get(msg.clientTime);
        if (sentAt !== undefined) {
          this.pendingBeats.delete(msg.clientTime);
          this.clock.add(sentAt, performance.now(), msg.serverTime);
          if (this.clock.synced) syncDiagnostics?.setRtt(this.clock.rtt);
        }
        break;
      }

      case 'playback:timeline': {
        if (!this.roomState || this.isRoomHost()) return;
        this.roomState.playback.position = msg.position;
        if (msg.rate !== undefined) {
          this.roomState.playback.rate = msg.rate;
        }
        this.roomState.playback.updatedAt = msg.updatedAt || Date.now();
        syncDiagnostics?.markTimeline();
        break;
      }

      case 'room:settings_update': {
        if (!this.roomState) break;
        this.roomState = {
          ...this.roomState,
          name: msg.name,
          visibility: msg.visibility,
          hasPassword: msg.hasPassword,
          locked: msg.locked,
          autoPauseOnBuffer: msg.autoPauseOnBuffer,
        };
        this.notifyState();
        break;
      }

      case 'error': {
        const errCode = (msg as any).code;
        if (typeof errCode === 'string' && errCode.startsWith('screen_') && !this.screenCapture?.active) {
          this.screenCapture = null;
        }
        logger.warn(`[Sala] Servidor: ${msg.message}`);
        if (errCode === 'kicked' || errCode === 'banned') {
          this.leaveRoom();
          if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
          }
          this.reconnectAttempts = 999;
        }
        for (const listener of this.errorListeners) {
          listener(msg.message, errCode);
        }
        break;
      }
    }
  }

  // --- Comandos de Controle (Host) ---

  public emitPlay(position: number) {
    if (this.isApplyingRemoteUpdate) return;
    this.send({
      type: 'playback:play',
      position: Math.max(0, position),
    });
  }

  public emitPause(position: number) {
    if (this.isApplyingRemoteUpdate) return;
    this.send({
      type: 'playback:pause',
      position: Math.max(0, position),
    });
  }

  public emitSeek(position: number) {
    if (this.isApplyingRemoteUpdate) return;
    this.send({
      type: 'playback:seek',
      position: Math.max(0, position),
    });
  }

  public emitRate(rate: number) {
    if (this.isApplyingRemoteUpdate) return;
    this.send({
      type: 'playback:rate',
      rate,
    });
  }

  public emitMedia(
    media: RoomMediaInput,
    initialPosition: number = 0
  ) {
    if (this.isApplyingRemoteUpdate) return;
    this.send({
      type: 'media:set',
      media,
      initialPosition,
    });
  }

  public emitReadiness(ready: boolean, state: MemberPlaybackState, currentTime: number, generation: number) {
    this.send({
      type: 'client:readiness',
      ready,
      state,
      currentTime,
      generation,
    });
  }

  public emitMediaClear(roomId: string, generation: number) {
    if (!this.canAutoAdvanceQueue(roomId, generation)) return;
    if (this.send({ type: 'media:clear', generation })) this.pendingMediaClear = generation;
  }

  public emitTransferHost(newHostId: string) {
    this.send({
      type: 'room:transfer_host',
      newHostId,
    });
  }

  public emitHostTimeline(position: number, rate?: number) {
    if (!this.isConnected || !this.isRoomHost()) return;
    this.send({
      type: 'playback:timeline',
      position: Math.max(0, position),
      rate,
    });
  }

  public getServerNow(): number {
    return this.clock.now();
  }

  /** Posição esperada da reprodução da sala agora (em segundos), ou null se não há sala conectada. */
  public getExpectedPlaybackTime(): number | null {
    if (!this.roomState) return null;
    const { playing, position, rate, updatedAt } = this.roomState.playback;
    if (!playing) return Math.max(0, position);
    const elapsed = Math.max(0, (this.clock.now() - updatedAt) / 1000);
    return Math.max(0, position + elapsed * rate);
  }

  public emitRoomSettings(settings: {
    name?: string;
    visibility?: RoomVisibility;
    password?: string | null;
    locked?: boolean;
    autoPauseOnBuffer?: boolean;
  }) {
    if (!this.isConnected || !this.isRoomHost()) return;
    this.send({ type: 'room:settings', ...settings });
  }

  public getPlaylist(): PlaylistItem[] {
    return this.roomState?.playlist || [];
  }

  public getRequests(): PlaylistItem[] {
    return this.roomState?.requests || [];
  }

  public emitRequestAdd(item: { url: string; title: string; mimeType?: string; fingerprint?: string }) {
    if (!this.isConnected) return;
    this.send({ type: 'request:add', ...item });
  }

  public emitRequestRemove(itemId: string) {
    if (!this.isConnected) return;
    this.send({ type: 'request:remove', itemId });
  }

  public emitRequestApprove(itemId: string, playNow?: boolean) {
    if (!this.isConnected || !this.isRoomHost()) return;
    this.send({ type: 'request:approve', itemId, playNow });
  }

  public subscribeRequestPlay(listener: (item: PlaylistItem) => void): () => void {
    this.requestPlayListeners.add(listener);
    return () => this.requestPlayListeners.delete(listener);
  }

  public emitPlaylistAdd(item: PlaylistAddItem) {
    if (!this.isConnected || !this.isRoomHost()) return false;
    return this.send({ type: 'playlist:add', ...item });
  }

  public addPlaylistItemConfirmed(item: PlaylistAddItem, roomId: string): Promise<PlaylistConfirmation> {
    if (!this.isConnected || this.ws?.readyState !== WebSocket.OPEN || this.currentRoomId !== roomId ||
        this.roomState?.roomId !== roomId || !this.isRoomHost()) {
      return Promise.resolve({ status: 'forbidden' });
    }
    const requestId = `add_${++this.playlistAddSequence}`;
    return new Promise((resolve) => {
      const finish = (result: PlaylistConfirmation) => {
        clearTimeout(timeout);
        this.pendingPlaylistAdds.delete(requestId);
        resolve(result);
      };
      const timeout = setTimeout(() => finish({ status: 'unconfirmed' }), PLAYLIST_ACK_TIMEOUT);
      this.pendingPlaylistAdds.set(requestId, finish);
      if (!this.send({ type: 'playlist:add', ...item, requestId })) finish({ status: 'unconfirmed' });
    });
  }

  private cancelPlaylistAdds() {
    for (const finish of this.pendingPlaylistAdds.values()) finish({ status: 'unconfirmed' });
  }

  public emitPlaylistRemove(itemId: string) {
    if (!this.isConnected) return;
    this.send({ type: 'playlist:remove', itemId });
  }

  /** `'up'`/`'down'` andam uma posição; um número leva o item direto para essa posição. */
  public emitPlaylistMove(itemId: string, target: 'up' | 'down' | number) {
    if (!this.isConnected || !this.isRoomHost()) return;
    this.send(typeof target === 'number' ? { type: 'playlist:move', itemId, toIndex: target } : { type: 'playlist:move', itemId, direction: target });
  }

  /** Host: diz à sala quais são os capítulos do vídeo atual (o servidor só aceita votos para pular capítulos dessa lista). */
  public emitChapters(url: string, chapters: Array<{ startTime: number; endTime?: number; title?: string }>) {
    if (!this.isConnected || !this.isRoomHost()) return;
    this.send({ type: 'media:chapters', url, chapters: chapters as any });
  }

  /** Espectador vota (ou retira o voto) para pular o capítulo que começa em `start`. O Host pula direto, sem votar. */
  public emitSkipVote(start: number, target: number, vote: boolean) {
    if (!this.isConnected || this.isRoomHost()) return;
    this.send({ type: 'skip:vote', start, target, vote });
  }

  public emitPlaylistTake(itemId: string) {
    if (!this.isConnected || !this.isRoomHost()) return;
    this.send({ type: 'playlist:take', itemId });
  }

  public emitKick(targetUserId: string) {
    if (!this.isConnected || !this.isRoomHost()) return;
    this.send({
      type: 'room:kick',
      targetUserId,
    });
  }

  public emitBan(targetUserId: string) {
    if (!this.isConnected || !this.isRoomHost()) return;
    this.send({
      type: 'room:ban',
      targetUserId,
    });
  }

  public emitUnban(targetUserId: string) {
    if (!this.isConnected || !this.isRoomHost()) return;
    this.send({
      type: 'room:unban',
      targetUserId,
    });
  }

  public getBannedMembers(): BannedMember[] {
    return this.roomState?.bannedMembers || [];
  }

  public sendChatMessage(text: string) {
    this.send({
      type: 'chat:send',
      text,
    });
  }

  // --- Linha do Tempo e Drift Correction (Seções 42 e 43) ---

  /** Onde o vídeo está agora neste navegador (segundos); sem player registrado, a posição esperada da sala. */
  public getPlayheadSeconds(): number {
    const t = this.getCurrentTimeCallback ? this.getCurrentTimeCallback() : 0;
    return Number.isFinite(t) && t > 0 ? t : this.getExpectedPosition();
  }

  /**
   * Posição esperada pela linha do tempo autoritativa do servidor
   */
  public getExpectedPosition(): number {
    if (!this.roomState) return 0;
    const { position, playing, rate, updatedAt } = this.roomState.playback;
    if (!playing) return Math.max(0, position);

    // `updatedAt` é hora do servidor: compara com a hora do servidor, não com o relógio daqui
    const elapsed = (this.clock.now() - updatedAt) / 1000;
    return Math.max(0, position + elapsed * rate);
  }

  /** Calcula a correção local usando a posição autoritativa da sala. */
  public calculateDrift(localCurrentTime: number): DriftCorrectionResult {
    if (!this.roomState || this.isRoomHost()) {
      return { drift: 0, action: 'none', targetTime: localCurrentTime };
    }
    return decideDrift(localCurrentTime, this.getExpectedPosition());
  }

  // --- Inscrições de Eventos ---

  public subscribeState(listener: SyncStateListener): () => void {
    this.stateListeners.add(listener);
    listener(this.roomState);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  public subscribePlayback(listener: PlaybackSyncListener): () => void {
    this.playbackListeners.add(listener);
    return () => {
      this.playbackListeners.delete(listener);
    };
  }

  public subscribeMedia(listener: MediaSyncListener): () => void {
    this.mediaListeners.add(listener);
    return () => {
      this.mediaListeners.delete(listener);
    };
  }

  private setSkipVote(skip: import('../types/sync').SkipVoteState | null) {
    this.skipVote = skip;
    for (const listener of this.skipVoteListeners) listener(skip);
  }

  public getSkipVote() {
    return this.skipVote;
  }

  public subscribeSkipVote(listener: SkipVoteListener): () => void {
    this.skipVoteListeners.add(listener);
    listener(this.skipVote);
    return () => {
      this.skipVoteListeners.delete(listener);
    };
  }

  public subscribeSkipPassed(listener: SkipPassedListener): () => void {
    this.skipPassedListeners.add(listener);
    return () => {
      this.skipPassedListeners.delete(listener);
    };
  }

  public subscribeChat(listener: ChatListener): () => void {
    this.chatListeners.add(listener);
    return () => {
      this.chatListeners.delete(listener);
    };
  }

  public subscribeError(listener: ErrorListener): () => void {
    this.errorListeners.add(listener);
    return () => {
      this.errorListeners.delete(listener);
    };
  }

  // --- Transmissão de tela (ScreenSignals) ---

  public getScreen(): RoomScreen | null {
    return this.roomState?.screen ?? null;
  }

  public getUserId(): string {
    return this.user.id;
  }

  public subscribeScreen(listener: (screen: RoomScreen | null) => void): () => void {
    this.screenListeners.add(listener);
    return () => {
      this.screenListeners.delete(listener);
    };
  }

  public subscribeScreenKey(listener: (key: ScreenKeyMaterial) => void): () => void {
    for (const key of [...this.screenKeys]) listener(key);
    this.screenKeyListeners.add(listener);
    return () => {
      this.screenKeyListeners.delete(listener);
    };
  }

  public subscribeScreenRotate(listener: () => void): () => void {
    this.screenRotateListeners.add(listener);
    return () => {
      this.screenRotateListeners.delete(listener);
    };
  }

  public emitScreenStart(quality: ScreenQualityId) {
    const captureId = crypto.randomUUID();
    this.screenCapture = { id: captureId, roomId: this.currentRoomId, active: false };
    this.send({ type: 'screen:start', quality, captureId });
  }

  public emitScreenLive() {
    if (this.screenCapture) this.screenCapture.active = true;
    this.send({ type: 'screen:live' });
  }

  public emitScreenStop() {
    this.screenCapture = null;
    this.send({ type: 'screen:stop' });
  }

  public emitScreenKey(key: ScreenKeyMaterial) {
    this.send({ type: 'screen:key', epoch: key.epoch, key: key.key });
  }

  public emitScreenUsage(bytes: number) {
    this.send({ type: 'screen:usage', bytes });
  }

  public emitScreenQuality(quality: ScreenQualityId) {
    this.send({ type: 'screen:quality', quality });
  }

  public emitScreenWatching(watching: boolean) {
    this.send({ type: 'screen:watching', watching });
  }

  public getScreenViewers(): Array<{ id: string; username: string }> {
    return this.screenViewers;
  }

  public subscribeScreenViewers(listener: (viewers: Array<{ id: string; username: string }>) => void): () => void {
    if (this.screenViewers.length) listener(this.screenViewers);
    this.screenViewersListeners.add(listener);
    return () => {
      this.screenViewersListeners.delete(listener);
    };
  }

  private setScreenViewers(viewers: Array<{ id: string; username: string }>) {
    this.screenViewers = viewers;
    for (const listener of [...this.screenViewersListeners]) listener(viewers);
  }

  /** A transmissão mudou (ou acabou): chaves de uma transmissão que não existe mais não servem para nada. */
  private afterScreenChange(prev: RoomScreen | null, next: RoomScreen | null) {
    if (next?.hostId !== this.user.id || (prev && prev.sessionId !== next.sessionId)) {
      this.screenCapture = null;
    }
    if (!next || (prev && prev.sessionId !== next.sessionId)) {
      this.screenKeys = [];
      if (this.screenViewers.length) this.setScreenViewers([]);
    }
    if (prev?.sessionId === next?.sessionId && prev?.live === next?.live) return;
    this.notifyScreen(next);
  }

  private notifyScreen(screen: RoomScreen | null) {
    for (const listener of [...this.screenListeners]) listener(screen);
  }

  private storeScreenKey(epoch: unknown, key: unknown) {
    if (typeof epoch !== 'number' || !Number.isInteger(epoch) || epoch < 1 || typeof key !== 'string' || !key) return;
    if (this.screenKeys.some((k) => k.epoch === epoch)) return;
    const material = { epoch, key };
    this.screenKeys = [...this.screenKeys, material].sort((a, b) => a.epoch - b.epoch).slice(-SCREEN_KEYS_KEPT);
    if (!this.screenKeys.includes(material)) return; // mais antiga que as guardadas
    for (const listener of [...this.screenKeyListeners]) listener(material);
  }

  private notifyState() {
    for (const listener of this.stateListeners) {
      listener(this.roomState);
    }
  }
}

export const syncManager = new SyncManager();

function formatClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
}
