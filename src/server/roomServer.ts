import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { WebSocketServer, WebSocket } from 'ws';
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Server as HttpsServer } from 'node:https';
import { issueRoomToken, verifyToken } from './access';
import { config } from './config';
import { isOriginAllowed } from './cors';
import { checkRate, clientIp } from './limits';
import { CATALOG_TITLE_MAX_LENGTH, PLAYLIST_MAX_ITEMS, REQUESTS_MAX_ITEMS, ROOM_RECONNECT_GRACE_MS, parseCatalogPlaybackRef, parseQueuedCatalogEpisode, playlistUrlKey, type PlaylistAddResult } from '../types/sync';
import { warmUpMedia } from './media/resolver';
import { pruneRoomUploads, uploadIdFromUrl } from './media/uploads';
import { uploadIndex } from './media/uploadIndex';
import { roomStore, type PersistedRoom, type RoomStore } from './roomStore';
import { isValidScreenEpoch, isValidScreenKey, newScreenSession, sanitizeUsageBytes, screenShareEnabled } from './screenShare';
import { recordScreenUsage } from './screenUsage';
import { screenQuality, type RoomScreen } from '../types/screen';
import { isExemptFromOpaque, isLinkId, linkIdFor, linksOf, resolveLinkId, scrubFor, type LinkEntry } from './links';
import type {
  ClientMessage,
  ServerMessage,
  SkipVoteState,
  RoomState,
  RoomMember,
  RoomMedia,
  RoomVisibility,
  RoomInitialSettings,
  PublicRoomActivity,
  PublicRoomMember,
  PublicRoomSummary,
  ChatMessage,
  MemberPlaybackState,
  BannedMember,
  PlaylistItem,
} from '../types/sync';

const scryptAsync = promisify(crypto.scrypt) as (password: string, salt: string, keylen: number) => Promise<Buffer>;

async function hashRoomPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await scryptAsync(password, salt, 32);
  return `${salt}:${derived.toString('hex')}`;
}

async function verifyRoomPassword(password: string, stored: string): Promise<boolean> {
  const [salt, expectedHex] = stored.split(':');
  if (!salt || !expectedHex) return false;
  try {
    const derived = await scryptAsync(password, salt, 32);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

interface ClientSession {
  ws: WebSocket;
  roomId: string;
  userId: string;
  username: string;
  avatarUrl?: string;
  platform?: 'discord' | 'web';
  isHost: boolean;
  ready: boolean;
  state: MemberPlaybackState;
  currentTime: number;
  lastPing: number;
  /** Quanto está atrás do Host (ms, negativo = adiantado), medido no último heartbeat. */
  behindMs?: number;
  /** O valor de `behindMs` que a sala viu na última lista de membros enviada. */
  behindShownMs?: number;
  /** O Host expulsou ou baniu: a chave da transmissão já foi pedida, a saída de vez não pede de novo. */
  removedByHost?: boolean;
}

interface RoomInternal {
  roomId: string;
  hostId: string;
  name?: string;
  visibility: RoomVisibility;
  passwordHash?: string;
  locked: boolean;
  autoPauseOnBuffer: boolean;
  autoPausedBy?: string;
  autoPauseTimer?: NodeJS.Timeout;
  lastAutoPauseAt?: number;
  createdAt: number;
  media: RoomMedia | null;
  playlist: PlaylistItem[];
  requests: PlaylistItem[];
  playback: {
    playing: boolean;
    position: number;
    rate: number;
    updatedAt: number;
  };
  /** Quando a lista de membros foi reenviada por mudança de atraso (limita a frequência). */
  behindBroadcastAt?: number;
  clients: Map<WebSocket, ClientSession>;
  chatHistory: ChatMessage[];
  cleanupTimer?: NodeJS.Timeout;
  emptySince?: number;
  pendingLeaves: Map<string, { timer: NodeJS.Timeout; session: ClientSession }>;
  announcedJoins: Set<string>;
  bannedMembers: Map<string, BannedMember>;
  /**
   * Sala restaurada do Redis depois de um restart: até este instante só o Host antigo pode reassumir o controle
   * (quem reconectar primeiro entra como espectador). Passado o prazo, vale a regra de sempre.
   */
  hostGraceUntil?: number;
  hostGraceTimer?: NodeJS.Timeout;
  /** Votação para pular o capítulo atual (só na memória: some com a troca de vídeo ou do ponto do vídeo). */
  skipVote?: { start: number; target: number; voters: Set<string>; lastBroadcast: string };
  /**
   * Transmissão de tela do Host (só na memória, nunca vai ao Redis). A chave de criptografia é repassada, não
   * persistida, e nunca entra em `room:state` nem em log.
   */
  screen?: {
    info: RoomScreen;
    captureId: string;
    key?: { epoch: number; key: string };
    usageBytes: number;
    rotateTimer?: NodeJS.Timeout;
    rotatePending?: boolean;
    /** Quem está assistindo (id sem o sufixo de aba -> apelido). Só o Host da transmissão fica sabendo. */
    viewers: Map<string, string>;
  };
  /** Itens que o Host acabou de tirar da fila para tocar: o `media:set` que vem logo depois ainda chega com o id deles. */
  takenLinks: Array<LinkEntry & { at: number }>;
  /** Geração do último vídeo removido, para o próximo não aceitar mensagens antigas. */
  lastMediaGeneration?: number;
}

export interface RoomMediaRef {
  url?: string;
  fingerprint?: string;
}

const mediaReleaseListeners = new Set<(candidate: RoomMediaRef, activeMedias: RoomMediaRef[]) => void>();
/** Registra quem precisa reagir quando uma mídia sai de uma sala (ex.: o HLS libera cache e lotes). */
export function onRoomMediaReleased(listener: (candidate: RoomMediaRef, activeMedias: RoomMediaRef[]) => void) {
  mediaReleaseListeners.add(listener);
}

/** O servidor dá `<id>_tab####` à segunda aba aberta pela mesma pessoa; o ban vale para o ID de verdade (todas as abas). */
export const baseUserId = (id: string) => id.replace(/_tab\d{4}$/, '');

/** Quanto tempo uma sala sem ninguém continua existindo (dá tempo de recarregar a página e voltar). */
const EMPTY_ROOM_TTL_MS = 30 * 1000;
// O join de um reload pode chegar antes do evento close do socket anterior.
const SCREEN_RELOAD_CLOSE_WAIT_MS = 1_000;
const SCREEN_CAPTURE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** O atraso de um membro só reenvia a lista de membros quando muda tanto assim, e no máximo com este intervalo. */
const BEHIND_CHANGE_MS = 1000;
const BEHIND_BROADCAST_GAP_MS = 2000;

/** Mensagens que mudam o que o Redis guarda (Host, configurações, banidos, fila, pedidos, chat, vídeo e posição). */
const PERSISTED_MESSAGES = new Set<string>([
  'playlist:add', 'playlist:remove', 'playlist:move', 'playlist:take', 'request:add', 'request:remove', 'request:approve', 'media:set',
  'media:clear', 'room:settings', 'room:transfer_host', 'room:ban', 'room:unban', 'chat:send',
  'playback:play', 'playback:pause', 'playback:seek', 'playback:rate', 'playback:timeline',
]);
const AUTO_PAUSE_MAX_MS = 15_000;
const AUTO_PAUSE_COOLDOWN_MS = 10_000;
/** O Host manda a posição a cada poucos segundos: gravar no máximo a cada 5 s por sala. */
const TIMELINE_PERSIST_GAP_MS = 5000;
/** Servidor parado por mais que isto: a sala volta pausada (não finge que o vídeo andou o tempo todo). */
const RESTORE_MAX_PLAYING_GAP_MS = 120_000;

/** Quanto tempo o item tirado da fila ainda pode ser tocado pelo id (o `playlist:take` e o `media:set` saem juntos). */
const TAKEN_LINK_TTL_MS = 2 * 60_000;
/** Identidade do vídeo que pode ir aos outros: só as que não carregam o link (`ih:`/`vh:`). */
const FINGERPRINT_RE = /^(ih|vh):[\w:|.\- ]{1,300}$/i;

/** Tempo máximo de validade de um preview efêmero de sala pública (só em RAM). */
export const PREVIEW_TTL_MS = 90_000;
/** Limite máximo de tamanho de um preview de sala pública (64 KiB). */
export const PREVIEW_MAX_BYTES = 65_536;

export type RoomPreviewMimeType = 'image/jpeg' | 'image/webp';

interface RoomPreviewEntry {
  data: Buffer;
  mimeType: RoomPreviewMimeType;
  version: number;
  updatedAt: number;
}

export class RoomManager {
  private rooms = new Map<string, RoomInternal>();
  private sessions = new WeakMap<WebSocket, ClientSession>();
  private socketIps = new WeakMap<WebSocket, string>();
  private socketQueues = new WeakMap<WebSocket, Promise<void>>();
  private pendingCreations = new Map<string, Promise<void>>();
  // Salas removidas por inatividade (para a Home distinguir "encerrada" de "código errado")
  private closedRooms = new Map<string, number>();
  private persistTimers = new Map<string, NodeJS.Timeout>();
  private lastPersisted = new Map<string, number>();
  private pendingSaves = new Set<Promise<void>>();
  /** Previews efêmeros de salas públicas (vivem apenas em RAM; nunca vão ao Redis nem ao RoomState). */
  private roomPreviews = new Map<string, RoomPreviewEntry>();
  private previewVersions = new Map<string, number>();

  constructor(private readonly store: RoomStore = roomStore) {}

  public setSocketIp(ws: WebSocket, ip: string) {
    this.socketIps.set(ws, ip);
  }

  private enqueueSocketOp(ws: WebSocket, op: () => Promise<void>): Promise<void> {
    const prev = this.socketQueues.get(ws) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(op);
    this.socketQueues.set(ws, next);
    void next.finally(() => {
      if (this.socketQueues.get(ws) === next) this.socketQueues.delete(ws);
    });
    return next;
  }

  public getRoomInfo(roomId: string): {
    exists: boolean;
    closed: boolean;
    members: number;
    hasMedia: boolean;
    name?: string;
    visibility?: RoomVisibility;
    hasPassword?: boolean;
    locked?: boolean;
  } {
    const room = this.rooms.get(roomId);
    if (room) {
      return {
        exists: true,
        closed: false,
        members: room.clients.size,
        hasMedia: Boolean(room.media),
        name: room.name,
        visibility: room.visibility,
        hasPassword: Boolean(room.passwordHash),
        locked: room.locked,
      };
    }
    return { exists: false, closed: this.closedRooms.has(roomId), members: 0, hasMedia: false };
  }

  /** Salas com gente conectada e quantas pessoas (cada pessoa conta uma vez, mesmo com várias abas). */
  public getStats(): { rooms: number; people: number } {
    let rooms = 0;
    const people = new Set<string>();
    for (const room of this.rooms.values()) {
      if (room.clients.size === 0) continue;
      rooms++;
      for (const c of room.clients.values()) people.add(baseUserId(c.userId));
    }
    return { rooms, people: people.size };
  }

  /** Lista exclusivamente salas públicas, abertas e com pelo menos 1 pessoa conectada. */
  public listPublicRooms(): PublicRoomSummary[] {
    const now = Date.now();
    const list: PublicRoomSummary[] = [];

    for (const room of this.rooms.values()) {
      if (room.visibility !== 'public' || room.locked || room.clients.size === 0) continue;

      const byBase = new Map<string, PublicRoomMember>();
      for (const c of room.clients.values()) {
        const bid = baseUserId(c.userId);
        const isHost = c.userId === room.hostId;
        const prev = byBase.get(bid);
        if (!prev || (isHost && !prev.isHost)) {
          byBase.set(bid, {
            username: c.username,
            ...(c.avatarUrl ? { avatarUrl: c.avatarUrl } : {}),
            isHost,
          });
        }
      }

      const ordered = Array.from(byBase.values()).sort((a, b) => (a.isHost === b.isHost ? 0 : a.isHost ? -1 : 1));
      const hostName = ordered.find((m) => m.isHost)?.username ?? ordered[0]?.username ?? '';
      const activity: PublicRoomActivity = room.screen ? 'screen' : room.media ? 'media' : 'idle';
      const preview = this.roomPreviews.get(room.roomId);
      const hasValidPreview = Boolean(preview && now - preview.updatedAt <= PREVIEW_TTL_MS);
      if (preview && !hasValidPreview) this.roomPreviews.delete(room.roomId);

      list.push({
        code: room.roomId,
        name: room.name || room.roomId,
        hostName,
        membersCount: ordered.length,
        members: ordered.slice(0, 8),
        createdAt: room.createdAt,
        hasMedia: Boolean(room.media),
        mediaTitle: room.media?.title || null,
        screenLive: Boolean(room.screen?.info.live),
        activity,
        previewUrl: hasValidPreview ? `/api/rooms/${encodeURIComponent(room.roomId)}/preview?v=${preview!.version}` : null,
      });
    }

    return list;
  }

  /** Grava preview efêmero em RAM apenas para sala pública, aberta e com clientes. */
  public setRoomPreview(
    roomId: string,
    data: Buffer,
    mimeType: RoomPreviewMimeType
  ): { ok: true; version: number } | { ok: false; reason: 'not_found' | 'not_public' } {
    const room = this.rooms.get(roomId);
    if (!room) return { ok: false, reason: 'not_found' };
    if (room.visibility !== 'public' || room.locked || room.clients.size === 0) {
      return { ok: false, reason: 'not_public' };
    }
    const version = (this.previewVersions.get(roomId) ?? 0) + 1;
    this.previewVersions.set(roomId, version);
    this.roomPreviews.set(roomId, {
      data: Buffer.from(data),
      mimeType,
      version,
      updatedAt: Date.now(),
    });
    return { ok: true, version };
  }

  /** Retorna o preview efêmero apenas se a sala continuar pública, aberta, com clientes e dentro do TTL. */
  public getRoomPreview(roomId: string): { data: Buffer; mimeType: RoomPreviewMimeType; version: number } | null {
    const room = this.rooms.get(roomId);
    if (!room || room.visibility !== 'public' || room.locked || room.clients.size === 0) return null;
    const preview = this.roomPreviews.get(roomId);
    if (!preview) return null;
    if (Date.now() - preview.updatedAt > PREVIEW_TTL_MS) {
      this.roomPreviews.delete(roomId);
      return null;
    }
    return { data: preview.data, mimeType: preview.mimeType, version: preview.version };
  }

  /** Remove o preview em RAM de uma sala. */
  public clearRoomPreview(roomId: string): void {
    this.roomPreviews.delete(roomId);
  }

  /** Ids dos envios que a sala usa agora: a mídia atual e os itens da fila. */
  public referencedUploadIds(roomId: string): Set<string> {
    const ids = new Set<string>();
    const room = this.rooms.get(roomId);
    if (!room) return ids;
    for (const url of [room.media?.url, ...room.playlist.map((i) => i.url)]) {
      const id = url ? uploadIdFromUrl(url) : null;
      if (id) ids.add(id);
    }
    return ids;
  }

  /** A pessoa está (ou acabou de cair e pode voltar) na sala, e não foi banida? */
  public isMember(roomId: string, userId: string): boolean {
    const room = this.rooms.get(roomId);
    if (!room || room.bannedMembers.has(baseUserId(userId))) return false;
    if (room.pendingLeaves.has(userId)) return true;
    for (const s of room.clients.values()) if (s.userId === userId) return true;
    return false;
  }

  /** Host de uma sala ativa, com conexão aberta agora. */
  public isHostMember(roomId: string, userId: string): boolean {
    const room = this.rooms.get(roomId);
    if (!room || room.hostId !== userId) return false;
    for (const s of room.clients.values()) if (s.userId === userId) return true;
    return false;
  }

  public isRoomActive(roomId: string): boolean {
    return this.rooms.has(roomId);
  }

  /** Transmissão de tela da sala, ou `null`. */
  public getScreen(roomId: string): RoomScreen | null {
    return this.rooms.get(roomId)?.screen?.info ?? null;
  }

  /** É o Host da transmissão e está conectado agora? */
  public isScreenBroadcaster(roomId: string, userId: string): boolean {
    const room = this.rooms.get(roomId);
    if (!room?.screen || room.screen.info.hostId !== userId || room.hostId !== userId) return false;
    for (const s of room.clients.values()) if (s.userId === userId) return true;
    return false;
  }

  /** Quantas salas estão transmitindo ao vivo agora. */
  public getScreenStats(): { live: number } {
    let live = 0;
    for (const room of this.rooms.values()) if (room.screen?.info.live) live++;
    return { live };
  }

  /** Encerra a transmissão da sala (idempotente). Sem dados sensíveis no log. */
  public endScreen(room: RoomInternal, reason: 'stopped' | 'host_left' | 'host_changed' | 'room_closed'): void {
    const screen = room.screen;
    if (!screen) return;
    if (screen.rotateTimer) clearTimeout(screen.rotateTimer);
    const hadViewers = screen.viewers.size > 0;
    room.screen = undefined;
    this.clearRoomPreview(room.roomId);
    console.log(`[Screen] Transmissão encerrada na sala "${room.roomId}" (${reason}).`);
    if (reason !== 'room_closed') {
      this.broadcast(room, { type: 'screen:state', screen: null });
      if (hadViewers) this.broadcastMembersUpdate(room);
    }
  }

  /** Toda troca de Host passa por aqui: a transmissão é de quem a iniciou e acaba quando outra pessoa assume. */
  private setHost(room: RoomInternal, userId: string): void {
    if (room.screen && room.screen.info.hostId !== userId) this.endScreen(room, 'host_changed');
    room.hostId = userId;
  }

  /** Manda a lista de quem assiste ao Host da transmissão (e só a ele). */
  private notifyScreenViewers(room: RoomInternal): void {
    const screen = room.screen;
    if (!screen) return;
    const viewers = [...screen.viewers].map(([id, username]) => ({ id, username }));
    for (const [ws, s] of room.clients) {
      if (s.userId === screen.info.hostId) this.send(ws, { type: 'screen:viewers', viewers });
    }
  }

  private dropScreenViewer(room: RoomInternal, userId: string): void {
    if (room.screen?.viewers.delete(baseUserId(userId))) {
      this.notifyScreenViewers(room);
      this.broadcastMembersUpdate(room);
    }
  }

  /**
   * Pede ao Host da transmissão uma chave nova (alguém saiu, foi expulso ou banido). Junta pedidos seguidos:
   * um só `screen:rotate_key` depois de 500 ms; um pedido feito depois disso abre outra janela.
   */
  private requestKeyRotation(room: RoomInternal): void {
    const screen = room.screen;
    if (!screen || screen.rotateTimer) return;
    screen.rotateTimer = setTimeout(() => {
      screen.rotateTimer = undefined;
      if (room.screen !== screen) return;
      screen.rotatePending = true;
      for (const [ws, s] of room.clients) {
        if (s.userId === screen.info.hostId) this.send(ws, { type: 'screen:rotate_key' });
      }
    }, 500);
  }

  /** Quando a sala foi encerrada (ms), ou `undefined` se ainda existe / o servidor não sabe. */
  public getClosedAt(roomId: string): number | undefined {
    return this.closedRooms.get(roomId);
  }

  /**
   * Quanto este membro está atrás do Host agora, pela posição que ele acabou de informar. A informação chega com
   * um atraso de rede, então ele já está um pouco além do que disse. Quando a diferença muda o bastante, a lista
   * de membros é reenviada para todos (no máximo a cada 2 s).
   */
  private updateBehind(room: RoomInternal, c: ClientSession, now: number) {
    const gapOk = now - (room.behindBroadcastAt ?? 0) >= BEHIND_BROADCAST_GAP_MS;
    if (c.userId === room.hostId || !room.playback.playing || !c.ready) {
      // Quem estava apontado como atrasado deixa de estar (sala pausada, vídeo recarregando): limpa na lista de todos
      const wasShown = c.behindShownMs !== undefined;
      c.behindMs = undefined;
      if (wasShown && gapOk) {
        room.behindBroadcastAt = now;
        this.broadcastMembersUpdate(room);
      }
      return;
    }
    const expected = this.calculateCurrentPosition(room.playback);
    const reported = c.currentTime + (c.lastPing / 1000) * room.playback.rate;
    c.behindMs = Math.round((expected - reported) * 1000);
    const changed = c.behindShownMs === undefined || Math.abs(c.behindMs - c.behindShownMs) >= BEHIND_CHANGE_MS;
    if (changed && gapOk) {
      room.behindBroadcastAt = now;
      this.broadcastMembersUpdate(room);
    }
  }

  private clearAutoPause(room: RoomInternal) {
    if (room.autoPauseTimer) {
      clearTimeout(room.autoPauseTimer);
      room.autoPauseTimer = undefined;
    }
    room.autoPausedBy = undefined;
  }

  /**
   * Quando `autoPauseOnBuffer` está ativo, pausa a sala se algum membro travar em buffering e retoma automaticamente
   * assim que todos voltarem a ficar prontos (com teto de 15 s para uma conexão caída não travar a sala).
   */
  private evaluateAutoPause(room: RoomInternal, trigger: ClientSession) {
    if (!room.autoPauseOnBuffer || !room.media || room.clients.size < 2) {
      if (room.autoPausedBy) this.clearAutoPause(room);
      return;
    }
    const isStalling = trigger.state === 'stalled' || (trigger.state === 'loading' && !trigger.ready);

    if (room.playback.playing && isStalling) {
      const now = Date.now();
      if (room.lastAutoPauseAt && now - room.lastAutoPauseAt < AUTO_PAUSE_COOLDOWN_MS) return;
      room.lastAutoPauseAt = now;
      const pos = this.calculateCurrentPosition(room.playback);
      room.playback = {
        playing: false,
        position: pos,
        rate: room.playback.rate,
        updatedAt: now,
      };
      room.autoPausedBy = trigger.username;
      if (room.autoPauseTimer) clearTimeout(room.autoPauseTimer);
      room.autoPauseTimer = setTimeout(() => {
        if (!room.autoPausedBy) return;
        room.autoPausedBy = undefined;
        room.autoPauseTimer = undefined;
        if (room.clients.size > 0 && !room.playback.playing) {
          room.playback = { ...room.playback, playing: true, updatedAt: Date.now() };
          this.broadcast(room, {
            type: 'playback:sync',
            playback: room.playback,
            action: 'play',
            triggeredBy: 'system',
            username: 'Sistema',
          });
        }
      }, AUTO_PAUSE_MAX_MS);
      room.autoPauseTimer.unref?.();

      // Usa `triggeredBy: 'system'` para pausar também o player de quem travou (evitando dessincronia ao recuperar buffer)
      this.broadcast(room, {
        type: 'playback:sync',
        playback: room.playback,
        action: 'pause',
        triggeredBy: 'system',
        username: trigger.username,
      });
      return;
    }

    if (room.autoPausedBy && !room.playback.playing) {
      const anyoneStalling = Array.from(room.clients.values()).some(
        (c) => c.state === 'stalled' || (c.state === 'loading' && !c.ready)
      );
      if (!anyoneStalling) {
        this.clearAutoPause(room);
        room.playback = { ...room.playback, playing: true, updatedAt: Date.now() };
        this.broadcast(room, {
          type: 'playback:sync',
          playback: room.playback,
          action: 'play',
          triggeredBy: 'system',
          username: 'Sistema',
        });
      }
    }
  }

  private recheckAutoPauseAfterLeave(room: RoomInternal) {
    if (!room.autoPausedBy) return;
    if (room.clients.size === 0) {
      this.clearAutoPause(room);
      return;
    }
    const anyoneStalling =
      room.clients.size >= 2 &&
      Array.from(room.clients.values()).some((c) => c.state === 'stalled' || (c.state === 'loading' && !c.ready));
    if (!anyoneStalling) {
      this.clearAutoPause(room);
      if (!room.playback.playing) {
        room.playback = { ...room.playback, playing: true, updatedAt: Date.now() };
        this.broadcast(room, {
          type: 'playback:sync',
          playback: room.playback,
          action: 'play',
          triggeredBy: 'system',
          username: 'Sistema',
        });
      }
    }
  }

  private calculateCurrentPosition(playback: RoomInternal['playback']): number {
    if (!playback.playing) {
      return Math.max(0, playback.position);
    }
    const elapsed = (Date.now() - playback.updatedAt) / 1000;
    return Math.max(0, playback.position + elapsed * playback.rate);
  }

  public getOrCreateRoom(
    roomId: string,
    initialHostId?: string,
    initialSettings?: { name?: string; visibility?: RoomVisibility; passwordHash?: string }
  ): RoomInternal {
    let room = this.rooms.get(roomId);
    if (!room) {
      const now = Date.now();
      room = {
        roomId,
        hostId: initialHostId || '',
        name: initialSettings?.name,
        visibility: initialSettings?.visibility ?? 'public',
        passwordHash: initialSettings?.passwordHash,
        locked: false,
        autoPauseOnBuffer: false,
        createdAt: now,
        media: null,
        playlist: [],
        requests: [],
        playback: {
          playing: false,
          position: 0,
          rate: 1.0,
          updatedAt: now,
        },
        clients: new Map(),
        chatHistory: [],
        pendingLeaves: new Map(),
        announcedJoins: new Set(),
        takenLinks: [],
        bannedMembers: new Map(),
      };
      this.rooms.set(roomId, room);
      this.closedRooms.delete(roomId);
      uploadIndex.reopenRoom(roomId); // a sala voltou: o envio dela volta a "não fechada"
      console.log(`[WatchParty] 🏠 Nova sala criada: "${roomId}"`);
      this.schedulePersist(room);
    } else if (room.cleanupTimer) {
      clearTimeout(room.cleanupTimer);
      room.cleanupTimer = undefined;
    }
    return room;
  }

  private memberSessions(room: RoomInternal): ClientSession[] {
    const byUserId = new Map<string, ClientSession>();
    for (const client of room.clients.values()) byUserId.set(client.userId, client);
    return [...byUserId.values()];
  }

  private toRoomMember(room: RoomInternal, c: ClientSession): RoomMember {
    return {
      id: c.userId,
      username: c.username,
      avatarUrl: c.avatarUrl,
      platform: c.platform || 'web',
      isHost: c.userId === room.hostId,
      ready: c.ready,
      state: c.state,
      currentTime: c.currentTime,
      ping: c.lastPing,
      watchingScreen: room.screen?.viewers.has(baseUserId(c.userId)) ? true : undefined,
      behindMs: room.playback.playing && c.userId !== room.hostId && c.ready ? c.behindMs : undefined,
    };
  }

  public getRoomState(room: RoomInternal): RoomState {
    const currentPos = this.calculateCurrentPosition(room.playback);
    const members = this.memberSessions(room).map((client) => this.toRoomMember(room, client));

    return {
      roomId: room.roomId,
      hostId: room.hostId,
      name: room.name,
      visibility: room.visibility,
      hasPassword: Boolean(room.passwordHash),
      locked: room.locked,
      autoPauseOnBuffer: room.autoPauseOnBuffer,
      createdAt: room.createdAt,
      media: room.media,
      playlist: room.playlist,
      requests: room.requests,
      playback: {
        playing: room.playback.playing,
        position: currentPos,
        rate: room.playback.rate,
        updatedAt: Date.now(),
      },
      members,
      bannedMembers: Array.from(room.bannedMembers ? room.bannedMembers.values() : []),
      screen: room.screen?.info ?? null,
    };
  }

  public broadcast(room: RoomInternal, message: ServerMessage, excludeWs?: WebSocket) {
    const payload = JSON.stringify(message);
    // Cada pessoa vê inteiro só o link que ela mesma enviou; o dos outros vai como id opaco
    const links = payload.includes('http') ? this.linksFor(room) : [];
    for (const [ws, session] of room.clients) {
      if (ws !== excludeWs && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(links.length ? scrubFor(links, session.userId, payload) : payload);
        } catch (err) {
          console.warn('[WatchParty] Erro ao enviar mensagem para socket:', err);
        }
      }
    }
  }

  public sendSystemChat(room: RoomInternal, text: string, excludeWs?: WebSocket, systemEvent?: ChatMessage['systemEvent']) {
    const chatMsg: ChatMessage = {
      id: `sys_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      userId: 'system',
      username: 'Sistema',
      text,
      timestamp: Date.now(),
      isSystem: true,
      ...(systemEvent ? { systemEvent } : {}),
    };

    if (systemEvent) {
      room.chatHistory.push(chatMsg);
      if (room.chatHistory.length > 100) room.chatHistory.shift();
    }
    // Avisos efêmeros de presença e reprodução ficam restritos aos membros conectados.
    this.broadcast(room, {
      type: 'chat:message',
      message: chatMsg,
    }, excludeWs);
  }

  /** Verifica se o token assinado comprova reconexão legítima de membro/Host da sala (impede spoofing de `user.id`). */
  private isAuthorizedRoomReconnect(room: RoomInternal, roomId: string, uid: string, accessToken?: string): boolean {
    if (!accessToken) return false;
    const tokenPayload = verifyToken(accessToken);
    const hasValidRoomToken =
      tokenPayload?.k === 'room' && tokenPayload.r === roomId && baseUserId(tokenPayload.u) === uid;
    if (!hasValidRoomToken) return false;
    const isExistingHost = Boolean(room.hostId) && uid === baseUserId(room.hostId);
    const isAlreadyMember =
      Array.from(room.clients.values()).some((c) => baseUserId(c.userId) === uid) ||
      Array.from(room.pendingLeaves.values()).some(
        (p) => !p.session.removedByHost && baseUserId(p.session.userId) === uid
      );
    return isExistingHost || isAlreadyMember;
  }

  private returningScreenPublisherId(room: RoomInternal, userId: string, accessToken?: string): string | undefined {
    if (!room.screen) return undefined;
    const token = verifyToken(accessToken);
    if (token?.k === 'room' && token.r === room.roomId && token.u === room.screen.info.hostId &&
        (token.u === userId || baseUserId(token.u) === userId)) {
      return token.u;
    }
  }

  private sanitizeInitialSettings(initialSettings?: RoomInitialSettings): {
    name?: string;
    visibility: RoomVisibility;
    password: string;
  } {
    const rawName = typeof initialSettings?.name === 'string' ? initialSettings.name.trim().slice(0, 48) : '';
    const visibility: RoomVisibility = initialSettings?.visibility === 'private' ? 'private' : 'public';
    const password =
      visibility === 'private' && typeof initialSettings?.password === 'string'
        ? initialSettings.password.trim().slice(0, 64)
        : '';
    return { name: rawName || undefined, visibility, password };
  }

  private roomSettingsUpdatePayload(room: RoomInternal): Extract<ServerMessage, { type: 'room:settings_update' }> {
    return {
      type: 'room:settings_update',
      name: room.name,
      visibility: room.visibility,
      hasPassword: Boolean(room.passwordHash),
      locked: room.locked,
      autoPauseOnBuffer: room.autoPauseOnBuffer,
    };
  }

  public handleJoin(
    ws: WebSocket,
    roomId: string,
    user: { id: string; username: string; avatarUrl?: string; platform?: 'discord' | 'web' },
    password?: string,
    accessToken?: string,
    initialSettings?: RoomInitialSettings,
    resumeScreenCaptureId?: string,
  ): void | Promise<void> {
    if (this.socketQueues.has(ws)) {
      return this.enqueueSocketOp(ws, async () => {
        if (ws.readyState === WebSocket.OPEN) {
          await this.runJoin(ws, roomId, user, password, accessToken, initialSettings, resumeScreenCaptureId, true);
        }
      });
    }
    return this.runJoin(ws, roomId, user, password, accessToken, initialSettings, resumeScreenCaptureId, false);
  }

  private runJoin(
    ws: WebSocket,
    roomId: string,
    user: { id: string; username: string; avatarUrl?: string; platform?: 'discord' | 'web' },
    password: string | undefined,
    accessToken: string | undefined,
    initialSettings: RoomInitialSettings | undefined,
    resumeScreenCaptureId: string | undefined,
    alreadyQueued: boolean,
    waitedForPublisherClose = false,
  ): void | Promise<void> {
    // Se há uma criação com senha em andamento para esta sala, aguarda concluir para evitar corrida durante o scrypt
    if (this.pendingCreations.has(roomId)) {
      const waitAndRetry = async () => {
        while (this.pendingCreations.has(roomId)) {
          await this.pendingCreations.get(roomId)!.catch(() => {});
        }
        if (ws.readyState !== WebSocket.OPEN) return;
        await this.runJoin(ws, roomId, user, password, accessToken, initialSettings, resumeScreenCaptureId, true, waitedForPublisherClose);
      };
      return alreadyQueued ? waitAndRetry() : this.enqueueSocketOp(ws, waitAndRetry);
    }

    const prevSession = this.sessions.get(ws);
    const existing = this.rooms.get(roomId);
    const uid = baseUserId(user.id);

    // 1. Checa banimento ANTES de senha/tranca e ANTES de sair da sala anterior (evita oráculo de senha/tranca e ejeção indevida)
    if (existing?.bannedMembers?.has(uid)) {
      console.log(`[WatchParty] ⛔ Usuário banido "${user.username}" (${user.id}) tentou entrar na sala "${roomId}".`);
      this.send(ws, { type: 'error', message: 'Você foi banido desta sala pelo Host.', code: 'banned' });
      if (!prevSession) {
        try {
          ws.close(4002, 'Banned by host');
        } catch {}
      }
      return;
    }

    if (existing) {
      if (!prevSession && !waitedForPublisherClose && resumeScreenCaptureId === undefined) {
        const publisherId = this.returningScreenPublisherId(existing, user.id, accessToken);
        const previousSocket = publisherId && [...existing.clients].find(
          ([socket, session]) => socket.readyState === WebSocket.OPEN && session.userId === publisherId,
        )?.[0];
        if (previousSocket) {
          const retryAfterClose = async () => {
            await this.waitForPublisherClose(previousSocket, ws);
            if (ws.readyState === WebSocket.OPEN) {
              await this.runJoin(ws, roomId, user, password, accessToken, initialSettings, resumeScreenCaptureId, true, true);
            }
          };
          return alreadyQueued ? retryAfterClose() : this.enqueueSocketOp(ws, retryAfterClose);
        }
      }

      // Sala existente: ignora initialSettings por completo.
      // 2. Token assinado válido libera reconexão mesmo em sala trancada ou com senha
      const hasAccessGate = existing.locked || (existing.visibility === 'private' && Boolean(existing.passwordHash));
      const authorizedByToken = hasAccessGate && this.isAuthorizedRoomReconnect(existing, roomId, uid, accessToken);

      if (!authorizedByToken) {
        // 3. Sala trancada pelo Host
        if (existing.locked) {
          this.send(ws, { type: 'error', message: 'Esta sala está trancada pelo Host.', code: 'room_locked' });
          return;
        }

        // 4. Sala privada com senha (sem senha e sem tranca entra livremente pelo link)
        if (existing.visibility === 'private' && existing.passwordHash) {
          const pw = typeof password === 'string' ? password.trim().slice(0, 64) : '';
          if (!pw) {
            this.send(ws, { type: 'error', message: 'Esta sala é privada e exige senha.', code: 'password_required' });
            return;
          }
          const ip = this.socketIps.get(ws) || 'ws';
          if (
            checkRate(ip, `ws-pw:${roomId}`, { max: 10, windowMs: 60_000 }) !== null ||
            checkRate(ip, 'ws-pw-global', { max: 30, windowMs: 60_000 }) !== null
          ) {
            this.send(ws, {
              type: 'error',
              message: 'Muitas tentativas de senha. Aguarde um momento.',
              code: 'rate_limited',
            });
            return;
          }
          const expectedHash = existing.passwordHash;
          const verifyAndJoin = async () => {
            const ok = await verifyRoomPassword(pw, expectedHash);
            if (ws.readyState !== WebSocket.OPEN) return;
            const current = this.rooms.get(roomId);
            if (current?.bannedMembers?.has(uid)) {
              this.send(ws, { type: 'error', message: 'Você foi banido desta sala pelo Host.', code: 'banned' });
              return;
            }
            if (!ok) {
              this.send(ws, { type: 'error', message: 'Senha incorreta.', code: 'wrong_password' });
              return;
            }
            if (current?.locked) {
              this.send(ws, { type: 'error', message: 'Esta sala está trancada pelo Host.', code: 'room_locked' });
              return;
            }
            if (current && current.visibility === 'private' && current.passwordHash && current.passwordHash !== expectedHash) {
              // Senha mudou durante o scrypt
              this.send(ws, { type: 'error', message: 'Senha incorreta.', code: 'wrong_password' });
              return;
            }
            this.completeJoin(ws, roomId, user, undefined, { accessToken, resumeScreenCaptureId });
          };
          return alreadyQueued ? verifyAndJoin() : this.enqueueSocketOp(ws, verifyAndJoin);
        }
      }

      this.completeJoin(ws, roomId, user, undefined, { accessToken, resumeScreenCaptureId });
      return;
    }

    // Sala nova: aplica initialSettings atomicamente
    const { name, visibility, password: initialPw } = this.sanitizeInitialSettings(initialSettings);
    if (initialPw) {
      let creationPromise!: Promise<void>;
      const createWithPassword = async () => {
        try {
          const hashed = await hashRoomPassword(initialPw);
          if (this.pendingCreations.get(roomId) === creationPromise) {
            this.pendingCreations.delete(roomId);
          }
          if (ws.readyState !== WebSocket.OPEN) return;
          if (!this.rooms.has(roomId)) {
            this.completeJoin(ws, roomId, user, { name, visibility, passwordHash: hashed });
            return;
          }
          await this.runJoin(ws, roomId, user, password, accessToken, undefined, resumeScreenCaptureId, true);
        } finally {
          if (this.pendingCreations.get(roomId) === creationPromise) {
            this.pendingCreations.delete(roomId);
          }
        }
      };
      creationPromise = alreadyQueued ? createWithPassword() : this.enqueueSocketOp(ws, createWithPassword);
      this.pendingCreations.set(roomId, creationPromise);
      return creationPromise;
    }

    this.completeJoin(ws, roomId, user, { name, visibility });
  }

  private waitForPublisherClose(publisher: WebSocket, incoming: WebSocket): Promise<void> {
    if (publisher.readyState !== WebSocket.OPEN || incoming.readyState !== WebSocket.OPEN) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        publisher.off('close', finish);
        incoming.off('close', finish);
        resolve();
      };
      const timer = setTimeout(finish, SCREEN_RELOAD_CLOSE_WAIT_MS);
      publisher.once('close', finish);
      incoming.once('close', finish);
    });
  }

  private completeJoin(
    ws: WebSocket,
    roomId: string,
    user: { id: string; username: string; avatarUrl?: string; platform?: 'discord' | 'web' },
    initialSettings?: { name?: string; visibility?: RoomVisibility; passwordHash?: string },
    reconnect?: { accessToken?: string; resumeScreenCaptureId?: string },
  ) {
    // Só sai da sala anterior depois que a entrada na nova sala foi autorizada
    const prevSession = this.sessions.get(ws);
    if (prevSession && prevSession.roomId !== roomId) {
      this.handleLeave(ws, true);
    }

    const room = this.getOrCreateRoom(roomId, user.id, initialSettings);

    if (room.bannedMembers && room.bannedMembers.has(baseUserId(user.id))) {
      console.log(`[WatchParty] ⛔ Usuário banido "${user.username}" (${user.id}) tentou entrar na sala "${roomId}".`);
      this.send(ws, { type: 'error', message: 'Você foi banido desta sala pelo Host.', code: 'banned' });
      try {
        ws.close(4002, 'Banned by host');
      } catch {}
      return;
    }

    // Recupere o ID efetivo do publicador antes de decidir se é outra aba ou uma reconexão.
    const screen = room.screen;
    const returningPublisherId = this.returningScreenPublisherId(room, user.id, reconnect?.accessToken);
    if (returningPublisherId) user.id = returningPublisherId;
    const sameLiveCapture =
      Boolean(returningPublisherId) && screen?.info.live && screen.captureId === reconnect?.resumeScreenCaptureId;

    const previousSocket = [...room.clients].find(([socket, client]) => socket !== ws && client.userId === user.id)?.[0];
    const pendingLeave = room.pendingLeaves.get(user.id);
    const publisherWithoutToken = screen?.info.hostId === user.id && !returningPublisherId;
    const anotherTab =
      (previousSocket?.readyState === WebSocket.OPEN && !sameLiveCapture) ||
      (publisherWithoutToken && Boolean(previousSocket || pendingLeave));
    if (anotherTab) {
      const suffix = Math.floor(1000 + Math.random() * 9000);
      user.id = user.id + '_tab' + suffix;
      console.log('[WatchParty] Conexão concorrente na sala "' + roomId + '". Novo ID atribuído: "' + user.id + '".');
    }

    // Se a sala estava sem host ou com host inválido, atribui ao novo usuário
    const hostBefore = room.hostId;
    const hostCanReturn = room.pendingLeaves.has(room.hostId);
    const hostConnected = Array.from(room.clients.values()).some((c) => c.userId === room.hostId);
    if (room.hostId && user.id === room.hostId) {
      // O Host antigo voltou (restart do servidor): a janela de prioridade acabou
      if (room.hostGraceTimer) clearTimeout(room.hostGraceTimer);
      room.hostGraceTimer = undefined;
      room.hostGraceUntil = undefined;
    } else if (!room.hostId || (!hostConnected && !hostCanReturn && !(room.hostGraceUntil !== undefined && Date.now() < room.hostGraceUntil))) {
      this.setHost(room, user.id);
    }
    if (room.hostId !== hostBefore) this.schedulePersist(room);

    const session: ClientSession = {
      ws,
      roomId,
      userId: user.id,
      username: user.username,
      avatarUrl: user.avatarUrl,
      platform: user.platform || 'web',
      isHost: room.hostId === user.id,
      ready: false,
      state: 'waiting',
      currentTime: 0,
      lastPing: 0,
    };

    const isReconnecting = !anotherTab && Boolean(pendingLeave || previousSocket);
    if (isReconnecting && pendingLeave) {
      clearTimeout(pendingLeave.timer);
      room.pendingLeaves.delete(user.id);
    }
    if (isReconnecting && previousSocket) {
      // O fechamento tardio do socket anterior não pertence à nova sessão.
      room.clients.delete(previousSocket);
      this.sessions.delete(previousSocket);
      if (previousSocket.readyState === WebSocket.OPEN) previousSocket.close();
    }

    if (isReconnecting && returningPublisherId && !sameLiveCapture) {
      this.endScreen(room, 'stopped');
    }

    room.clients.set(ws, session);
    this.sessions.set(ws, session);

    console.log(
      `[WatchParty] 👤 "${user.username}" (${session.userId}) ${isReconnecting ? 'reconectou silenciosamente' : 'entrou'} na sala "${roomId}". Membros: ${room.clients.size}`
    );

    // Envia estado completo atualizado para quem acabou de entrar (Late join)
    const currentState = this.getRoomState(room);
    this.send(ws, {
      type: 'room:state',
      state: currentState,
      assignedUserId: session.userId,
      accessToken: issueRoomToken(roomId, session.userId),
    });

    // Votação para pular em andamento: o recém-chegado também a vê
    if (room.skipVote) this.send(ws, { type: 'skip:votes', skip: this.skipVoteState(room) });

    if (isReconnecting && sameLiveCapture && screen) {
      this.notifyScreenViewers(room);
      if (screen.rotatePending && !screen.rotateTimer) this.send(ws, { type: 'screen:rotate_key' });
    }

    // Transmissão com chave: quem entra agora a recebe (o Host da transmissão é quem a gera)
    if (room.screen?.key && session.userId !== room.screen.info.hostId) {
      this.send(ws, { type: 'screen:key', epoch: room.screen.key.epoch, key: room.screen.key.key });
    }

    // Envia histórico de chat recente para o novo membro
    for (const msg of room.chatHistory.slice(-20)) {
      this.send(ws, {
        type: 'chat:message',
        message: msg,
      });
    }

    // Envia confirmação de entrada para o próprio membro que acabou de entrar
    this.send(ws, {
      type: 'chat:message',
      message: {
        id: `sys_join_${Date.now()}_${user.id}`,
        userId: 'system',
        username: 'Sistema',
        text: `Você entrou na sala "${roomId}".`,
        timestamp: Date.now(),
        isSystem: true,
      },
    });

    // Só notifica os demais membros uma ÚNICA vez por usuário e se houver outros membros
    const joinKey = `${user.id}_${user.username}`;
    if (!room.announcedJoins.has(joinKey) && !room.announcedJoins.has(user.id)) {
      room.announcedJoins.add(joinKey);
      room.announcedJoins.add(user.id);
      if (room.clients.size > 1 && !isReconnecting) {
        this.sendSystemChat(room, `${user.username} entrou na sala.`, ws);
      }
    }
    this.broadcastMembersUpdate(room);
  }

  public handleLeave(ws: WebSocket, immediate = false) {
    for (const [roomId, room] of this.rooms.entries()) {
      const session = room.clients.get(ws);
      if (session) {
        room.clients.delete(ws);
        this.sessions.delete(ws);
        if (room.clients.size === 0) {
          room.emptySince = Date.now();
          this.clearRoomPreview(roomId);
        }
        this.recheckAutoPauseAfterLeave(room);
        console.log(`[WatchParty] 🔌 Socket de "${session.username}" desconectado na sala "${roomId}". Restam ativos: ${room.clients.size}`);

        const hasRemainingConnection = Array.from(room.clients.values()).some((s) => s.userId === session.userId);
        if (!hasRemainingConnection) {
          if (room.pendingLeaves.has(session.userId)) {
            clearTimeout(room.pendingLeaves.get(session.userId)!.timer);
            room.pendingLeaves.delete(session.userId);
          }

          const finalizeLeave = () => {
            room.pendingLeaves.delete(session.userId);
            const isBack = Array.from(room.clients.values()).some((s) => s.userId === session.userId);
            if (!isBack) {
              room.announcedJoins.delete(session.userId);
              console.log(`[WatchParty] 🚪 "${session.username}" saiu definitivamente da sala "${roomId}".`);
              if (room.clients.size > 0) {
                this.sendSystemChat(room, `${session.username} saiu da sala.`);
              }

              // Transmissão: sem o Host dela acaba; se foi outra pessoa, a chave precisa girar
              if (room.screen?.info.hostId === session.userId) this.endScreen(room, 'host_left');
              else {
                if (!session.removedByHost) this.requestKeyRotation(room);
                this.dropScreenViewer(room, session.userId);
              }

              // Se o Host saiu definitivamente, elege o próximo participante ativo como novo Host
              if (room.hostId === session.userId && room.clients.size > 0) {
                const nextClient = room.clients.values().next().value;
                if (nextClient) {
                  this.setHost(room, nextClient.userId);
                  nextClient.isHost = true;
                  this.schedulePersist(room);
                  console.log(`[WatchParty] 👑 Novo Host eleito para sala "${roomId}": "${nextClient.username}"`);
                  this.sendSystemChat(room, `👑 ${nextClient.username} é o novo Host da sala.`);
                }
              }

              this.broadcastMembersUpdate(room);

              // Conta o prazo desde a última conexão cair, incluindo o tempo para reconectar.
              if (room.clients.size === 0 && room.pendingLeaves.size === 0 && room.emptySince !== undefined) {
                const remaining = EMPTY_ROOM_TTL_MS - (Date.now() - room.emptySince);
                if (remaining <= 0) this.closeEmptyRoom(room);
                else room.cleanupTimer = setTimeout(() => this.closeEmptyRoom(room), remaining);
              }
            }
          };

          if (immediate) {
            finalizeLeave();
          } else {
            const leaveTimer = setTimeout(finalizeLeave, ROOM_RECONNECT_GRACE_MS);
            room.pendingLeaves.set(session.userId, { timer: leaveTimer, session });
          }
        }
        break;
      }
    }
  }

  /** Encerra uma sala que ficou sem ninguém: marca o fechamento (o prazo dos envios conta daqui) e apaga o estado do Redis. */
  private closeEmptyRoom(room: RoomInternal) {
    const roomId = room.roomId;
    // Alguém voltou a tempo (ou a sala já foi trocada): não encerra
    if (this.rooms.get(roomId) !== room || room.clients.size > 0 || room.pendingLeaves.size > 0) return;
    if (room.hostGraceTimer) clearTimeout(room.hostGraceTimer);
    this.clearAutoPause(room);
    this.endScreen(room, 'room_closed');
    this.clearRoomPreview(roomId);
    this.previewVersions.delete(roomId);
    const pending = this.persistTimers.get(roomId);
    if (pending) clearTimeout(pending);
    this.persistTimers.delete(roomId);
    this.lastPersisted.delete(roomId);
    const closedAt = Date.now();
    const closedMedia: RoomMediaRef | undefined = room.media
      ? { url: room.media.url, fingerprint: room.media.fingerprint }
      : undefined;
    this.rooms.delete(roomId);
    this.closedRooms.set(roomId, closedAt);
    this.releaseUnusedMediaHls(closedMedia);
    uploadIndex.closeRoom(roomId, closedAt); // persiste nos metadados: o prazo sobrevive ao restart
    this.track(this.store.remove(roomId)); // sala fechada não guarda nem a fila
    console.log(`[WatchParty] 🧹 Sala vazia "${roomId}" encerrada após ${EMPTY_ROOM_TTL_MS / 1000}s sem ninguém.`);
  }

  /** Notifica ouvintes (ex.: HLS compartilhado) quando uma mídia sai de uma sala, enviando as mídias ainda ativas. */
  private releaseUnusedMediaHls(media: RoomMediaRef | undefined) {
    if (!media?.url && !media?.fingerprint) return;
    if (mediaReleaseListeners.size === 0) return;
    const activeMedias: RoomMediaRef[] = [];
    for (const active of this.rooms.values()) {
      if (active.media) {
        activeMedias.push({ url: active.media.url, fingerprint: active.media.fingerprint });
      }
    }
    for (const listener of mediaReleaseListeners) {
      try {
        listener(media, activeMedias);
      } catch {
        // um ouvinte com defeito não impede o fechamento ou troca de mídia da sala
      }
    }
  }

  /** O Host antigo não voltou dentro da janela: o primeiro conectado assume (a regra de quando o Host sai). */
  private electHostIfMissing(room: RoomInternal) {
    room.hostGraceUntil = undefined;
    room.hostGraceTimer = undefined;
    if (this.rooms.get(room.roomId) !== room || room.clients.size === 0) return;
    if (Array.from(room.clients.values()).some((c) => c.userId === room.hostId)) return;
    const next = room.clients.values().next().value;
    if (!next) return;
    this.setHost(room, next.userId);
    next.isHost = true;
    console.log(`[WatchParty] 👑 O Host antigo não voltou a tempo; novo Host da sala "${room.roomId}": "${next.username}"`);
    this.sendSystemChat(room, `👑 ${next.username} é o novo Host da sala.`);
    this.broadcastMembersUpdate(room);
    this.schedulePersist(room);
  }

  // ───────────── estado das salas no Redis ─────────────

  private track(save: Promise<void>) {
    this.pendingSaves.add(save);
    void save.finally(() => this.pendingSaves.delete(save));
  }

  /** O que o Redis guarda da sala (a posição é a de agora, com o tempo corrido se estiver tocando). */
  private snapshot(room: RoomInternal): PersistedRoom {
    return {
      v: 1,
      roomId: room.roomId,
      hostId: room.hostId,
      name: room.name,
      visibility: room.visibility,
      passwordHash: room.passwordHash,
      locked: room.locked,
      autoPauseOnBuffer: room.autoPauseOnBuffer,
      createdAt: room.createdAt,
      media: room.media,
      lastMediaGeneration: room.lastMediaGeneration,
      playlist: room.playlist,
      requests: room.requests,
      chatHistory: room.chatHistory.slice(-50),
      bans: Array.from(room.bannedMembers.values()),
      playback: { playing: room.playback.playing, position: this.calculateCurrentPosition(room.playback), rate: room.playback.rate },
      savedAt: Date.now(),
    };
  }

  /** Agenda a gravação (debounce de 250 ms, ou o intervalo pedido): nada aqui espera o Redis. */
  private schedulePersist(room: RoomInternal, minGapMs = 250) {
    if (this.persistTimers.has(room.roomId)) return;
    const wait = Math.max(250, (this.lastPersisted.get(room.roomId) ?? 0) + minGapMs - Date.now());
    const timer = setTimeout(() => {
      this.persistTimers.delete(room.roomId);
      this.persistNow(room.roomId);
    }, wait);
    timer.unref?.();
    this.persistTimers.set(room.roomId, timer);
  }

  private persistNow(roomId: string): Promise<void> {
    const room = this.rooms.get(roomId);
    if (!room) return Promise.resolve();
    this.lastPersisted.set(roomId, Date.now());
    const save = this.store.save(this.snapshot(room));
    this.track(save);
    return save;
  }

  /** No encerramento do servidor: grava o estado mais novo de todas as salas e espera o Redis confirmar. */
  public async flushPersistence(): Promise<void> {
    for (const timer of this.persistTimers.values()) clearTimeout(timer);
    this.persistTimers.clear();
    await Promise.all(Array.from(this.rooms.keys()).map((id) => this.persistNow(id)));
    await Promise.all(Array.from(this.pendingSaves));
  }

  /**
   * Na subida: recria as salas gravadas, sem ninguém conectado. O Host antigo tem `hostGraceMs` de prioridade; sala que
   * ninguém reocupar encerra sozinha depois da janela mais o prazo de sala vazia. Devolve quantas voltaram.
   */
  public async restore(): Promise<number> {
    const { rooms, closed } = await this.store.loadAll();
    for (const c of closed) if (!this.closedRooms.has(c.roomId)) this.closedRooms.set(c.roomId, c.at);

    const now = Date.now();
    let restored = 0;
    for (const p of rooms) {
      const downtime = now - p.savedAt;
      if (this.rooms.has(p.roomId) || downtime > config.roomStateTtlMs) continue;
      const playing = p.playback.playing && downtime < RESTORE_MAX_PLAYING_GAP_MS;
      const room: RoomInternal = {
        roomId: p.roomId,
        hostId: p.hostId,
        name: p.name,
        visibility: p.visibility ?? 'public',
        passwordHash: p.passwordHash,
        locked: p.locked === true,
        autoPauseOnBuffer: p.autoPauseOnBuffer ?? false,
        createdAt: p.createdAt ?? p.savedAt,
        media: p.media,
        lastMediaGeneration: p.lastMediaGeneration,
        playlist: p.playlist,
        requests: p.requests ?? [],
        playback: { playing, position: p.playback.position + (playing ? (downtime / 1000) * p.playback.rate : 0), rate: p.playback.rate, updatedAt: now },
        clients: new Map(),
        chatHistory: p.chatHistory ?? [],
        pendingLeaves: new Map(),
        announcedJoins: new Set(),
        takenLinks: [],
        bannedMembers: new Map(p.bans.map((b) => [b.userId, b])),
        hostGraceUntil: now + config.hostGraceMs,
      };
      this.rooms.set(p.roomId, room);
      this.closedRooms.delete(p.roomId);
      room.hostGraceTimer = setTimeout(() => this.electHostIfMissing(room), config.hostGraceMs);
      room.cleanupTimer = setTimeout(() => this.closeEmptyRoom(room), config.hostGraceMs + EMPTY_ROOM_TTL_MS);
      room.hostGraceTimer.unref?.();
      room.cleanupTimer.unref?.();
      restored++;
    }
    if (restored) {
      console.log(`[WatchParty] ♻️ ${restored} sala(s) restaurada(s) do Redis; o Host antigo tem ${Math.round(config.hostGraceMs / 1000)} s para voltar.`);
    }
    return restored;
  }

  // ───────────── voto para pular abertura/encerramento ─────────────

  /** Quantas pessoas (IDs únicos, sem o sufixo de aba) há na sala agora. */
  private memberIds(room: RoomInternal): Set<string> {
    return new Set(Array.from(room.clients.values()).map((c) => baseUserId(c.userId)));
  }

  /** Mais da metade da sala (o Host conta na sala, mas não vota: ele pula direto). */
  private skipVotesNeeded(room: RoomInternal): number {
    return Math.floor(this.memberIds(room).size / 2) + 1;
  }

  private skipVoteState(room: RoomInternal): SkipVoteState | null {
    const v = room.skipVote;
    if (!v) return null;
    return { start: v.start, target: v.target, votes: v.voters.size, needed: this.skipVotesNeeded(room), voters: [...v.voters] };
  }

  /** Capítulo da mídia da sala que bate com o pedido: o destino do pulo vem da lista do Host, nunca do voto. */
  private findChapter(room: RoomInternal, start: number, target: number) {
    return room.media?.chapters?.find(
      (c) => c.endTime !== undefined && Math.abs(c.startTime - start) < 0.5 && Math.abs(c.endTime - target) < 0.5 && c.endTime > c.startTime
    );
  }

  private clearSkipVote(room: RoomInternal) {
    if (!room.skipVote) return;
    room.skipVote = undefined;
    this.broadcast(room, { type: 'skip:votes', skip: null });
  }

  private resetMediaPlayback(room: RoomInternal, position: number) {
    room.playback = { playing: false, position, rate: 1, updatedAt: Date.now() };
    for (const client of room.clients.values()) {
      client.ready = false;
      client.state = 'waiting';
      client.currentTime = 0;
      client.behindMs = undefined;
      client.behindShownMs = undefined;
    }
    this.clearSkipVote(room);
    this.clearAutoPause(room);
    this.clearRoomPreview(room.roomId);
  }

  /**
   * Confere a votação depois de qualquer mudança (voto, entrada ou saída de alguém): tira votos de quem saiu, avisa a sala
   * quando algo mudou e, se passou da metade, manda o Host pular (o seek continua sendo dele).
   */
  private refreshSkipVote(room: RoomInternal) {
    const v = room.skipVote;
    if (!v) return;
    const present = this.memberIds(room);
    for (const id of [...v.voters]) if (!present.has(id)) v.voters.delete(id);
    const needed = this.skipVotesNeeded(room);

    if (v.voters.size >= needed) {
      const { start, target } = v;
      room.skipVote = undefined;
      console.log(`[WatchParty] ⏭️ Sala "${room.roomId}" aprovou pular ${start.toFixed(1)}s → ${target.toFixed(1)}s (${v.voters.size}/${needed}).`);
      this.sendSystemChat(room, `⏭️ A sala votou para pular (${v.voters.size}/${present.size}).`);
      for (const [ws, c] of room.clients) if (c.userId === room.hostId) this.send(ws, { type: 'skip:passed', start, target });
      this.broadcast(room, { type: 'skip:votes', skip: null });
      return;
    }
    if (v.voters.size === 0) {
      room.skipVote = undefined;
      this.broadcast(room, { type: 'skip:votes', skip: null });
      return;
    }
    const signature = `${v.voters.size}/${needed}/${[...v.voters].sort().join(',')}`;
    if (signature === v.lastBroadcast) return;
    v.lastBroadcast = signature;
    this.broadcast(room, { type: 'skip:votes', skip: this.skipVoteState(room) });
  }

  private handleSkipVote(room: RoomInternal, session: ClientSession, msg: { start: number; target: number; vote: boolean }) {
    // Host pula direto pelo botão dele; voto de quem sai do que a sala conhece não vale
    if (baseUserId(session.userId) === baseUserId(room.hostId)) return;
    if (!Number.isFinite(msg.start) || !Number.isFinite(msg.target)) return;
    const chapter = this.findChapter(room, msg.start, msg.target);
    if (!chapter || chapter.endTime === undefined) return;

    const voter = baseUserId(session.userId);
    // Só uma votação por vez: um voto em outro capítulo começa uma nova (a anterior já não vale: o vídeo andou)
    if (!room.skipVote || room.skipVote.start !== chapter.startTime) {
      if (!msg.vote) return;
      room.skipVote = { start: chapter.startTime, target: chapter.endTime, voters: new Set(), lastBroadcast: '' };
    }
    if (msg.vote) room.skipVote.voters.add(voter);
    else room.skipVote.voters.delete(voter);
    this.refreshSkipVote(room);
  }

  public broadcastMembersUpdate(room: RoomInternal) {
    const clients = this.memberSessions(room);
    const members = clients.map((client) => this.toRoomMember(room, client));
    for (const client of clients) client.behindShownMs = client.behindMs;

    this.broadcast(room, {
      type: 'members:update',
      members,
      hostId: room.hostId,
    });
    this.refreshSkipVote(room);
  }

  /** Links da sala que passam pela troca por id (mídia, fila e o que acabou de sair dela). */
  private linksFor(room: RoomInternal): LinkEntry[] {
    const now = Date.now();
    room.takenLinks = room.takenLinks.filter((l) => now - l.at < TAKEN_LINK_TTL_MS);
    const links = linksOf(room);
    for (const t of room.takenLinks) if (!links.some((l) => l.id === t.id)) links.push(t);
    return links;
  }

  /** O link de verdade por trás de um id da sala (as rotas com `?url=` usam). */
  public resolveLink(roomId: string, id: string): string | null {
    const room = this.rooms.get(roomId);
    if (!room || !isLinkId(id)) return null;
    return (resolveLinkId(room, id) ?? this.linksFor(room).find((l) => l.id === id) ?? null)?.url ?? null;
  }

  public send(ws: WebSocket, message: ServerMessage) {
    if (ws.readyState === WebSocket.OPEN) {
      try {
        let payload = JSON.stringify(message);
        const session = this.sessions.get(ws);
        const room = session && this.rooms.get(session.roomId);
        if (room && payload.includes('http')) payload = scrubFor(this.linksFor(room), session!.userId, payload);
        ws.send(payload);
      } catch (e) {
        console.warn('[WatchParty] Falha ao enviar mensagem:', e);
      }
    }
  }

  public handleClientMessage(ws: WebSocket, raw: string): void | Promise<void> {
    let msg: ClientMessage;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'room:join') {
      const user = msg.user;
      if (
        typeof msg.roomId !== 'string' ||
        !/^[\w-]{1,64}$/.test(msg.roomId) ||
        !user ||
        typeof user.id !== 'string' ||
        user.id.length === 0 ||
        user.id.length > 96 ||
        typeof user.username !== 'string'
      ) {
        this.send(ws, { type: 'error', message: 'Dados de entrada inválidos.', code: 'bad_request' });
        return;
      }
      const pw = typeof msg.password === 'string' ? msg.password.trim().slice(0, 64) : undefined;
      const accessToken = typeof msg.accessToken === 'string' ? msg.accessToken : undefined;
      const initialSettings =
        msg.initialSettings && typeof msg.initialSettings === 'object' && !Array.isArray(msg.initialSettings)
          ? msg.initialSettings
          : undefined;
      return this.handleJoin(
        ws,
        msg.roomId,
        { ...user, username: user.username.trim().slice(0, 32) || 'Espectador' },
        pw,
        accessToken,
        initialSettings,
        typeof msg.resumeScreenCaptureId === 'string' ? msg.resumeScreenCaptureId : undefined,
      );
    }

    // Localiza a sessão do cliente
    let clientSession: ClientSession | undefined;
    let currentRoom: RoomInternal | undefined;
    for (const room of this.rooms.values()) {
      if (room.clients.has(ws)) {
        currentRoom = room;
        clientSession = room.clients.get(ws);
        break;
      }
    }

    if (!currentRoom || !clientSession) {
      this.send(ws, { type: 'error', message: 'Você não está conectado a nenhuma sala ativa.' });
      return;
    }

    const isHost = currentRoom.hostId === clientSession.userId;

    switch (msg.type) {
      case 'room:leave': {
        this.handleLeave(ws, true);
        break;
      }

      case 'room:settings': {
        if (!isHost) return;
        if (typeof msg.name === 'string') {
          const clean = msg.name.trim().slice(0, 48);
          currentRoom.name = clean || undefined;
        }
        if (msg.visibility === 'public' || msg.visibility === 'private') {
          currentRoom.visibility = msg.visibility;
          if (msg.visibility === 'public') {
            currentRoom.passwordHash = undefined;
          } else {
            this.clearRoomPreview(currentRoom.roomId);
          }
        }
        if (typeof msg.locked === 'boolean') {
          currentRoom.locked = msg.locked;
          if (msg.locked) this.clearRoomPreview(currentRoom.roomId);
        }
        if (typeof msg.autoPauseOnBuffer === 'boolean') {
          currentRoom.autoPauseOnBuffer = msg.autoPauseOnBuffer;
          if (!msg.autoPauseOnBuffer) {
            this.clearAutoPause(currentRoom);
          }
        }
        if (msg.password === null) {
          currentRoom.passwordHash = undefined;
        } else if (typeof msg.password === 'string') {
          const pw = msg.password.trim().slice(0, 64);
          if (pw) {
            const roomRef = currentRoom;
            const hostUserId = clientSession.userId;
            return this.enqueueSocketOp(ws, async () => {
              const hashed = await hashRoomPassword(pw);
              if (this.rooms.get(roomRef.roomId) !== roomRef || roomRef.hostId !== hostUserId) return;
              roomRef.passwordHash = hashed;
              roomRef.visibility = 'private';
              this.clearRoomPreview(roomRef.roomId);
              this.broadcast(roomRef, this.roomSettingsUpdatePayload(roomRef));
              this.schedulePersist(roomRef, 250);
            });
          }
        }
        this.broadcast(currentRoom, this.roomSettingsUpdatePayload(currentRoom));
        break;
      }

      case 'playback:play': {
        if (!isHost) {
          console.warn(`[WatchParty] Usuário não-host tentou dar play: ${clientSession.username}`);
          return;
        }
        this.clearAutoPause(currentRoom);
        currentRoom.playback = {
          playing: true,
          position: Math.max(0, msg.position),
          rate: currentRoom.playback.rate,
          updatedAt: Date.now(),
        };

        this.broadcast(currentRoom, {
          type: 'playback:sync',
          playback: currentRoom.playback,
          action: 'play',
          triggeredBy: clientSession.userId,
          username: clientSession.username,
        });
        break;
      }

      case 'playback:pause': {
        if (!isHost) return;
        this.clearAutoPause(currentRoom);
        currentRoom.playback = {
          playing: false,
          position: Math.max(0, msg.position),
          rate: currentRoom.playback.rate,
          updatedAt: Date.now(),
        };

        this.broadcast(currentRoom, {
          type: 'playback:sync',
          playback: currentRoom.playback,
          action: 'pause',
          triggeredBy: clientSession.userId,
          username: clientSession.username,
        });
        break;
      }

      case 'playback:seek': {
        if (!isHost) return;
        currentRoom.playback = {
          playing: currentRoom.playback.playing,
          position: Math.max(0, msg.position),
          rate: currentRoom.playback.rate,
          updatedAt: Date.now(),
        };
        const sv = currentRoom.skipVote;
        if (sv && (currentRoom.playback.position < sv.start - 0.5 || currentRoom.playback.position >= sv.target)) this.clearSkipVote(currentRoom);

        this.broadcast(currentRoom, {
          type: 'playback:sync',
          playback: currentRoom.playback,
          action: 'seek',
          triggeredBy: clientSession.userId,
          username: clientSession.username,
        });
        break;
      }

      case 'playback:rate': {
        if (!isHost) return;
        const currentPos = this.calculateCurrentPosition(currentRoom.playback);
        currentRoom.playback = {
          playing: currentRoom.playback.playing,
          position: currentPos,
          rate: Math.max(0.25, Math.min(3.0, msg.rate)),
          updatedAt: Date.now(),
        };

        this.broadcast(currentRoom, {
          type: 'playback:sync',
          playback: currentRoom.playback,
          action: 'rate',
          triggeredBy: clientSession.userId,
          username: clientSession.username,
        });
        break;
      }

      case 'playlist:add': {
        const requestId = typeof msg.requestId === 'string' && /^[\w-]{1,64}$/.test(msg.requestId) ? msg.requestId : undefined;
        const confirm = (result: PlaylistAddResult) => {
          if (requestId) this.send(ws, { type: 'playlist:add:result', requestId, result });
        };
        if (!isHost) return confirm({ status: 'forbidden' });
        const url = typeof msg.url === 'string' ? msg.url.trim() : '';
        if (!/^https?:\/\//i.test(url) || url.length > 4096) return confirm({ status: 'invalid-url' });
        if (currentRoom.playlist.length >= PLAYLIST_MAX_ITEMS) return confirm({ status: 'full' });
        if (currentRoom.playlist.some((i) => playlistUrlKey(i.url) === playlistUrlKey(url))) return confirm({ status: 'duplicate' });
        const catalogEpisode = parseQueuedCatalogEpisode(msg.catalogEpisode);
        const title = (typeof msg.title === 'string' ? msg.title.trim() : '').slice(0, catalogEpisode ? 360 : 200) || 'Vídeo';
        const itemId = `pl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
        currentRoom.playlist.push({
          id: itemId,
          url,
          title,
          mimeType: typeof msg.mimeType === 'string' ? msg.mimeType.slice(0, 100) : undefined,
          fingerprint: typeof msg.fingerprint === 'string' && FINGERPRINT_RE.test(msg.fingerprint) ? msg.fingerprint : undefined,
          catalogEpisode,
          addedById: clientSession.userId,
          addedBy: clientSession.username,
        });
        confirm({ status: 'added', itemId });
        this.sendSystemChat(currentRoom, `➕ ${clientSession.username} adicionou à fila: "${title}"`);
        // Sonda o link já: o primeiro acesso a um vídeo novo é o que o TorBox/Torrentio limita (429), e é melhor
        // isso acontecer agora, sem ninguém esperando, do que na hora de tocar
        if (!/youtube/i.test(msg.mimeType || '')) warmUpMedia(url);
        this.broadcast(currentRoom, { type: 'playlist:update', playlist: currentRoom.playlist });
        break;
      }

      case 'request:add': {
        const url = typeof msg.url === 'string' ? msg.url.trim() : '';
        if (!/^https?:\/\//i.test(url) || url.length > 4096) return;
        if (currentRoom.requests.length >= REQUESTS_MAX_ITEMS) return;
        const key = playlistUrlKey(url);
        if (
          currentRoom.requests.some((i) => playlistUrlKey(i.url) === key) ||
          currentRoom.playlist.some((i) => playlistUrlKey(i.url) === key)
        ) {
          return;
        }
        const title = (typeof msg.title === 'string' ? msg.title.trim() : '').slice(0, 200) || 'Vídeo';
        currentRoom.requests.push({
          id: `rq_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
          url,
          title,
          mimeType: typeof msg.mimeType === 'string' ? msg.mimeType.slice(0, 100) : undefined,
          fingerprint: typeof msg.fingerprint === 'string' && FINGERPRINT_RE.test(msg.fingerprint) ? msg.fingerprint : undefined,
          addedById: clientSession.userId,
          addedBy: clientSession.username,
        });
        this.sendSystemChat(currentRoom, `${clientSession.username} pediu: "${title}"`);
        this.broadcast(currentRoom, { type: 'requests:update', requests: currentRoom.requests });
        break;
      }

      case 'request:remove': {
        const item = currentRoom.requests.find((i) => i.id === msg.itemId);
        if (!item || (!isHost && item.addedById !== clientSession.userId)) return;
        currentRoom.requests = currentRoom.requests.filter((i) => i.id !== item.id);
        if (isHost) {
          const host = clientSession.username;
          this.sendSystemChat(currentRoom, `${host} recusou o pedido: "${item.title}"`, undefined, {
            type: 'request-rejected', host, title: item.title,
          });
        }
        this.broadcast(currentRoom, { type: 'requests:update', requests: currentRoom.requests });
        break;
      }

      case 'request:approve': {
        if (!isHost) return;
        const req = currentRoom.requests.find((i) => i.id === msg.itemId);
        if (!req) return;
        if (msg.playNow) {
          // Guarda em takenLinks antes de remover de requests para que o envio ao Host e o media:set seguinte usem lk_…
          const exempt = isExemptFromOpaque(req.url);
          const opaqueId = exempt ? req.url : linkIdFor(currentRoom.roomId, req.url);
          if (!exempt) {
            const taken = { id: opaqueId, url: req.url, ownerId: req.addedById, at: Date.now() };
            currentRoom.takenLinks = [
              taken,
              ...currentRoom.takenLinks.filter((l) => l.id !== opaqueId),
            ].slice(0, 5);
          }
          currentRoom.requests = currentRoom.requests.filter((i) => i.id !== req.id);
          this.broadcast(currentRoom, { type: 'requests:update', requests: currentRoom.requests });
          const hostSeesReal = exempt || baseUserId(req.addedById) === baseUserId(clientSession.userId);
          this.send(ws, {
            type: 'request:play',
            item: hostSeesReal ? req : { ...req, url: opaqueId },
          });
          break;
        }
        const key = playlistUrlKey(req.url);
        const alreadyInPlaylist = currentRoom.playlist.some((i) => playlistUrlKey(i.url) === key);
        if (!alreadyInPlaylist && currentRoom.playlist.length >= PLAYLIST_MAX_ITEMS) {
          this.send(ws, { type: 'error', message: 'A fila está cheia.' });
          return;
        }
        currentRoom.requests = currentRoom.requests.filter((i) => i.id !== req.id);
        if (!alreadyInPlaylist) {
          currentRoom.playlist.push({ ...req });
          if (!/youtube/i.test(req.mimeType || '')) warmUpMedia(req.url);
          this.sendSystemChat(currentRoom, `➕ ${clientSession.username} aprovou para a fila: "${req.title}"`);
          this.broadcast(currentRoom, { type: 'playlist:update', playlist: currentRoom.playlist });
        }
        this.broadcast(currentRoom, { type: 'requests:update', requests: currentRoom.requests });
        break;
      }

      case 'playlist:remove': {
        const item = currentRoom.playlist.find((i) => i.id === msg.itemId);
        // Quem adicionou pode tirar o próprio item; o Host tira qualquer um
        if (!item || (!isHost && item.addedById !== clientSession.userId)) return;
        currentRoom.playlist = currentRoom.playlist.filter((i) => i.id !== item.id);
        this.sendSystemChat(currentRoom, `➖ ${clientSession.username} removeu da fila: "${item.title}"`);
        this.broadcast(currentRoom, { type: 'playlist:update', playlist: currentRoom.playlist });
        break;
      }

      case 'playlist:move': {
        if (!isHost) return;
        const from = currentRoom.playlist.findIndex((i) => i.id === msg.itemId);
        const to = Number.isInteger(msg.toIndex) ? (msg.toIndex as number) : msg.direction === 'up' ? from - 1 : msg.direction === 'down' ? from + 1 : -1;
        if (from < 0 || to < 0 || to >= currentRoom.playlist.length || to === from) return;
        const [moved] = currentRoom.playlist.splice(from, 1);
        currentRoom.playlist.splice(to, 0, moved);
        this.broadcast(currentRoom, { type: 'playlist:update', playlist: currentRoom.playlist });
        break;
      }

      case 'playlist:take': {
        if (!isHost) return;
        const taken = currentRoom.playlist.find((i) => i.id === msg.itemId);
        if (!taken) return;
        // O `media:set` do vídeo tirado chega logo depois, ainda com o id dele
        currentRoom.takenLinks = [...this.linksFor(currentRoom).filter((l) => l.url === taken.url).map((l) => ({ ...l, at: Date.now() })), ...currentRoom.takenLinks].slice(0, 5);
        currentRoom.playlist = currentRoom.playlist.filter((i) => i.id !== msg.itemId);
        this.broadcast(currentRoom, { type: 'playlist:update', playlist: currentRoom.playlist });
        break;
      }

      case 'media:set': {
        if (!isHost) return;
        // O Host toca o link que enviou agora ou, pelo id, o de um item da fila (que continua sendo de quem o adicionou)
        let mediaUrl = msg.media.url;
        let ownerId = clientSession.userId;
        if (isLinkId(mediaUrl)) {
          const known = this.linksFor(currentRoom).find((l) => l.id === mediaUrl);
          if (!known) return;
          mediaUrl = known.url;
          ownerId = known.ownerId;
        }
        const previousMedia: RoomMediaRef | undefined = currentRoom.media
          ? { url: currentRoom.media.url, fingerprint: currentRoom.media.fingerprint }
          : undefined;
        const newGeneration = (currentRoom.media?.generation ?? currentRoom.lastMediaGeneration ?? 0) + 1;
        const catalogTitle = typeof msg.media.catalogTitle === 'string' ? msg.media.catalogTitle.trim().slice(0, CATALOG_TITLE_MAX_LENGTH) : '';
        const catalog = parseCatalogPlaybackRef(msg.media.catalog);
        currentRoom.media = {
          generation: newGeneration,
          url: mediaUrl,
          ownerId,
          fingerprint: typeof msg.media.fingerprint === 'string' && FINGERPRINT_RE.test(msg.media.fingerprint) ? msg.media.fingerprint : undefined,
          title: msg.media.title,
          ...(catalogTitle ? { catalogTitle } : {}),
          ...(catalog ? { catalog } : {}),
          duration: msg.media.duration,
          parsedTorrent: msg.media.parsedTorrent,
          chapters: msg.media.chapters,
          subtitles: msg.media.subtitles,
          audioTracks: msg.media.audioTracks,
        };

        this.resetMediaPlayback(currentRoom, msg.initialPosition || 0);
        console.log(`[WatchParty] 🎬 Nova mídia definida na sala "${currentRoom.roomId}": "${msg.media.title}"`);
        if (
          previousMedia &&
          (previousMedia.url !== currentRoom.media.url || previousMedia.fingerprint !== currentRoom.media.fingerprint)
        ) {
          this.releaseUnusedMediaHls(previousMedia);
        }
        // Trocou de vídeo: o envio que estava tocando (e mais nenhum item da sala) pode sair do disco
        pruneRoomUploads(currentRoom.roomId, this.referencedUploadIds(currentRoom.roomId));
        this.sendSystemChat(currentRoom, `🎬 ${clientSession.username} carregou: "${msg.media.title || 'Novo Vídeo'}"`);

        this.broadcast(currentRoom, {
          type: 'media:sync',
          media: currentRoom.media,
          generation: newGeneration,
          triggeredBy: clientSession.userId,
          username: clientSession.username,
        });

        this.broadcast(currentRoom, {
          type: 'room:state',
          state: this.getRoomState(currentRoom),
        });
        break;
      }

      case 'media:clear': {
        const media = currentRoom.media;
        if (!isHost || !media || msg.generation !== media.generation) return;
        currentRoom.lastMediaGeneration = media.generation;
        currentRoom.media = null;
        this.resetMediaPlayback(currentRoom, 0);
        this.releaseUnusedMediaHls({ url: media.url, fingerprint: media.fingerprint });
        pruneRoomUploads(currentRoom.roomId, this.referencedUploadIds(currentRoom.roomId));
        this.broadcast(currentRoom, { type: 'room:state', state: this.getRoomState(currentRoom) });
        break;
      }

      case 'playback:timeline': {
        if (!isHost) return;
        const now = Date.now();
        currentRoom.playback = {
          playing: currentRoom.playback.playing,
          position: Math.max(0, msg.position),
          rate: msg.rate !== undefined ? Math.max(0.25, Math.min(3.0, msg.rate)) : currentRoom.playback.rate,
          updatedAt: now,
        };

        // Transmite a timeline autoritativa do Host para todos os espectadores na sala
        this.broadcast(
          currentRoom,
          {
            type: 'playback:timeline',
            position: currentRoom.playback.position,
            rate: currentRoom.playback.rate,
            updatedAt: now,
          },
          ws
        );
        break;
      }

      case 'media:chapters': {
        const chaptersUrl = isLinkId(msg.url) ? this.resolveLink(currentRoom.roomId, msg.url) : msg.url;
        if (!isHost || !currentRoom.media || chaptersUrl !== currentRoom.media.url || !Array.isArray(msg.chapters)) return;
        // Dado do cliente: só números finitos e títulos curtos, no máximo 200 capítulos
        const chapters = msg.chapters
          .slice(0, 200)
          .filter((c) => c && Number.isFinite(c.startTime) && (c.endTime === undefined || Number.isFinite(c.endTime)))
          .map((c) => ({ startTime: c.startTime, endTime: c.endTime, title: String(c.title ?? '').slice(0, 200) }));
        currentRoom.media = { ...currentRoom.media, chapters: chapters as any };
        this.schedulePersist(currentRoom);
        break;
      }

      case 'skip:vote': {
        this.handleSkipVote(currentRoom, clientSession, msg);
        break;
      }

      case 'client:readiness': {
        if (msg.generation !== undefined && msg.generation !== currentRoom.media?.generation) return;
        clientSession.ready = msg.ready;
        clientSession.state = msg.state;
        clientSession.currentTime = msg.currentTime;
        if (!clientSession.ready) clientSession.behindMs = undefined;
        this.evaluateAutoPause(currentRoom, clientSession);
        this.broadcastMembersUpdate(currentRoom);
        break;
      }

      case 'client:heartbeat': {
        const now = Date.now();
        // O cliente mede a ida e volta com a própria hora; `now - clientTime` só serve antes disso (e erra se os relógios diferem)
        clientSession.lastPing =
          typeof msg.rtt === 'number' && msg.rtt >= 0 && msg.rtt < 60_000 ? Math.round(msg.rtt / 2) : Math.max(0, now - msg.clientTime);
        clientSession.currentTime = msg.currentTime;
        this.updateBehind(currentRoom, clientSession, now);

        this.send(ws, {
          type: 'server:heartbeat_ack',
          clientTime: msg.clientTime,
          serverTime: now,
        });
        break;
      }

      case 'screen:start': {
        if (!isHost) return;
        if (!screenShareEnabled()) {
          this.send(ws, { type: 'error', message: 'A transmissão de tela está desligada.', code: 'screen_disabled' });
          return;
        }
        if (currentRoom.screen) {
          this.send(ws, { type: 'error', message: 'Já existe uma transmissão nesta sala.', code: 'screen_active' });
          return;
        }
        const quality = screenQuality(msg.quality);
        if (!quality) {
          this.send(ws, { type: 'error', message: 'Qualidade de transmissão inválida.', code: 'screen_bad_quality' });
          return;
        }
        if (typeof msg.captureId !== 'string' || !SCREEN_CAPTURE_ID.test(msg.captureId)) {
          this.send(ws, { type: 'error', message: 'Identificador de captura inválido.', code: 'screen_bad_capture' });
          return;
        }
        let active = 0;
        for (const r of this.rooms.values()) if (r.screen) active++;
        if (active >= config.screenShare.maxLive) {
          this.send(ws, { type: 'error', message: 'Há transmissões demais no momento.', code: 'screen_busy' });
          return;
        }
        currentRoom.screen = {
          info: newScreenSession(currentRoom.roomId, clientSession.userId, quality.id),
          captureId: msg.captureId,
          usageBytes: 0,
          viewers: new Map(),
        };
        console.log(`[Screen] Transmissão iniciada na sala "${currentRoom.roomId}" (${quality.id}).`);
        this.broadcast(currentRoom, { type: 'screen:state', screen: currentRoom.screen.info });
        break;
      }

      case 'screen:live': {
        const screen = currentRoom.screen;
        if (!isHost || !screen || screen.info.hostId !== clientSession.userId || screen.info.live) return;
        screen.info = { ...screen.info, live: true };
        this.broadcast(currentRoom, { type: 'screen:state', screen: screen.info });
        break;
      }

      case 'screen:stop': {
        if (!isHost || currentRoom.screen?.info.hostId !== clientSession.userId) return;
        this.endScreen(currentRoom, 'stopped');
        break;
      }

      case 'screen:key': {
        const screen = currentRoom.screen;
        if (!isHost || !screen || screen.info.hostId !== clientSession.userId) return;
        if (!isValidScreenEpoch(msg.epoch) || !isValidScreenKey(msg.key)) return;
        const current = screen.key;
        if (current && (msg.epoch < current.epoch || (msg.epoch === current.epoch && msg.key !== current.key))) return;
        if (!current || msg.epoch > current.epoch) screen.rotatePending = false;
        screen.key = { epoch: msg.epoch, key: msg.key };
        // Só quem está na sala agora recebe; o Host da transmissão já tem a chave
        for (const [peerWs, peer] of currentRoom.clients) {
          if (peer.userId !== screen.info.hostId) this.send(peerWs, { type: 'screen:key', epoch: msg.epoch, key: msg.key });
        }
        break;
      }

      case 'screen:quality': {
        const screen = currentRoom.screen;
        if (!isHost || !screen || screen.info.hostId !== clientSession.userId) return;
        const quality = screenQuality(msg.quality);
        if (!quality || quality.id === screen.info.quality) return;
        screen.info = { ...screen.info, quality: quality.id };
        this.broadcast(currentRoom, { type: 'screen:state', screen: screen.info });
        break;
      }

      case 'screen:watching': {
        const screen = currentRoom.screen;
        if (!screen || !screen.info.live || typeof msg.watching !== 'boolean') return;
        const id = baseUserId(clientSession.userId);
        if (id === baseUserId(screen.info.hostId)) return; // o Host (ou outra aba dele) não "assiste" à própria transmissão
        if (msg.watching) {
          if (screen.viewers.get(id) === clientSession.username) return;
          screen.viewers.set(id, clientSession.username);
          this.notifyScreenViewers(currentRoom);
          this.broadcastMembersUpdate(currentRoom);
        } else {
          this.dropScreenViewer(currentRoom, id);
        }
        break;
      }

      case 'screen:usage': {
        const screen = currentRoom.screen;
        if (!isHost || !screen || screen.info.hostId !== clientSession.userId) return;
        const delta = sanitizeUsageBytes(msg.bytes, screen.usageBytes);
        if (delta === null) return;
        const viewers = new Set<string>();
        for (const c of currentRoom.clients.values()) viewers.add(baseUserId(c.userId));
        viewers.delete(baseUserId(screen.info.hostId));
        screen.usageBytes += delta;
        recordScreenUsage(delta, viewers.size);
        break;
      }

      case 'room:transfer_host': {
        if (!isHost) return;
        const targetMember = Array.from(currentRoom.clients.values()).find((c) => c.userId === msg.newHostId);
        if (targetMember) {
          this.setHost(currentRoom, targetMember.userId);
          console.log(`[WatchParty] 👑 Controle transferido para "${targetMember.username}"`);
          this.sendSystemChat(currentRoom, `👑 ${clientSession.username} transferiu o controle para ${targetMember.username}.`);
          this.broadcastMembersUpdate(currentRoom);
        }
        break;
      }

      case 'room:kick': {
        if (!isHost) return;
        const targetUserId = msg.targetUserId;
        if (targetUserId === clientSession.userId) return; // Não pode expulsar a si mesmo

        for (const [targetWs, targetSession] of Array.from(currentRoom.clients.entries())) {
          if (targetSession.userId === targetUserId) {
            console.log(`[WatchParty] 👢 "${clientSession.username}" expulsou "${targetSession.username}" (${targetUserId}) da sala "${currentRoom.roomId}".`);
            this.send(targetWs, {
              type: 'error',
              message: 'Você foi expulso da sala pelo Host.',
              code: 'kicked',
            });
            this.sendSystemChat(currentRoom, `👢 ${targetSession.username} foi expulso da sala.`);
            try {
              targetWs.close(4001, 'Kicked by host');
            } catch {}
            targetSession.removedByHost = true;
            this.handleLeave(targetWs, true);
            this.requestKeyRotation(currentRoom); // o expulso ainda tem a chave: gira já, sem esperar a saída de vez
            this.dropScreenViewer(currentRoom, targetSession.userId);
          }
        }
        break;
      }

      case 'room:ban': {
        if (!isHost) return;
        const targetUserId = baseUserId(String(msg.targetUserId));
        if (targetUserId === baseUserId(clientSession.userId)) return; // o Host não bane a si mesmo (nem a própria outra aba)

        let bannedName = 'Usuário';
        let bannedAvatar: string | undefined;
        let bannedPlatform: 'discord' | 'web' = 'web';

        for (const [targetWs, targetSession] of Array.from(currentRoom.clients.entries())) {
          if (baseUserId(targetSession.userId) === targetUserId) {
            bannedName = targetSession.username;
            bannedAvatar = targetSession.avatarUrl;
            bannedPlatform = targetSession.platform || 'web';
            console.log(`[WatchParty] 🔨 "${clientSession.username}" baniu "${targetSession.username}" (${targetUserId}) da sala "${currentRoom.roomId}".`);
            this.send(targetWs, {
              type: 'error',
              message: 'Você foi banido desta sala pelo Host.',
              code: 'banned',
            });
            this.sendSystemChat(currentRoom, `🔨 ${targetSession.username} foi banido permanentemente da sala.`);
            try {
              targetWs.close(4002, 'Banned by host');
            } catch {}
            targetSession.removedByHost = true;
            this.handleLeave(targetWs, true);
            this.requestKeyRotation(currentRoom); // o banido ainda tem a chave: gira já
            this.dropScreenViewer(currentRoom, targetSession.userId);
          }
        }

        if (!currentRoom.bannedMembers) {
          currentRoom.bannedMembers = new Map();
        }
        currentRoom.bannedMembers.set(targetUserId, {
          userId: targetUserId,
          username: bannedName,
          avatarUrl: bannedAvatar,
          platform: bannedPlatform,
          bannedAt: Date.now(),
        });

        this.broadcast(currentRoom, {
          type: 'room:bans_update',
          bannedMembers: Array.from(currentRoom.bannedMembers.values()),
        });
        this.broadcast(currentRoom, {
          type: 'room:state',
          state: this.getRoomState(currentRoom),
        });
        break;
      }

      case 'room:unban': {
        if (!isHost) return;
        const targetUserId = baseUserId(String(msg.targetUserId));
        if (currentRoom.bannedMembers && currentRoom.bannedMembers.has(targetUserId)) {
          const unbanned = currentRoom.bannedMembers.get(targetUserId);
          currentRoom.bannedMembers.delete(targetUserId);
          console.log(`[WatchParty] 🕊️ "${clientSession.username}" desbaniu "${unbanned?.username || targetUserId}" da sala "${currentRoom.roomId}".`);
          this.sendSystemChat(currentRoom, `🕊️ ${unbanned?.username || 'Usuário'} foi desbanido da sala.`);
          this.broadcast(currentRoom, {
            type: 'room:bans_update',
            bannedMembers: Array.from(currentRoom.bannedMembers.values()),
          });
          this.broadcast(currentRoom, {
            type: 'room:state',
            state: this.getRoomState(currentRoom),
          });
        }
        break;
      }

      case 'user:update': {
        const oldName = clientSession.username;
        const newName = (msg.username || '').trim().slice(0, 32);
        if (newName && newName !== oldName) {
          clientSession.username = newName;
          if (msg.avatarUrl !== undefined) clientSession.avatarUrl = msg.avatarUrl;
          console.log(`[WatchParty] ✏️ "${oldName}" alterou nome para "${newName}" na sala "${currentRoom.roomId}"`);
          // Anuncia no chat para todos, inclusive quem trocou (também "Espectador #1234" → nome real)
          this.sendSystemChat(currentRoom, `${oldName} agora se chama ${newName}.`);
          this.broadcastMembersUpdate(currentRoom);
        }
        break;
      }

      case 'chat:send': {
        const text = (msg.text || '').trim().slice(0, 1000);
        if (!text) return;

        const chatMsg: ChatMessage = {
          id: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          userId: clientSession.userId,
          username: clientSession.username,
          avatarUrl: clientSession.avatarUrl,
          text,
          timestamp: Date.now(),
        };

        currentRoom.chatHistory.push(chatMsg);
        if (currentRoom.chatHistory.length > 100) currentRoom.chatHistory.shift();

        this.broadcast(currentRoom, {
          type: 'chat:message',
          message: chatMsg,
        });
        break;
      }
    }

    if (PERSISTED_MESSAGES.has(msg.type)) {
      this.schedulePersist(currentRoom, msg.type === 'playback:timeline' ? TIMELINE_PERSIST_GAP_MS : 250);
    }
  }
}

export const roomManager = new RoomManager();

/**
 * Registra o servidor WebSocket no servidor HTTP/HTTPS existente do Vite
 */
export function setupWebSocketServer(httpServer: any) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });

  httpServer.on('upgrade', (req: IncomingMessage, socket, head) => {
    const url = req.url || '';
    // Suporte às rotas diretas e com prefixo proxy do Discord
    const isWatchPartyWs =
      url.startsWith('/api/ws') ||
      url.startsWith('/ws') ||
      url.startsWith('/.proxy/api/ws') ||
      url.startsWith('/.proxy/ws');

    if (isWatchPartyWs) {
      // Origem de outro site não abre WebSocket (evita que uma página qualquer controle a sala do visitante)
      if (!isOriginAllowed(req.headers.origin, req.headers)) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    }
  });

  wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
    roomManager.setSocketIp(ws, clientIp(req));
    console.log('[WatchParty] 🔌 Nova conexão WebSocket estabelecida de:', req.url);

    ws.on('message', (data) => {
      void roomManager.handleClientMessage(ws, data.toString());
    });

    ws.on('close', () => {
      roomManager.handleLeave(ws);
    });

    ws.on('error', (err) => {
      console.warn('[WatchParty] Erro de WebSocket:', err);
      roomManager.handleLeave(ws);
    });
  });

  console.log('[WatchParty] ✅ Servidor WebSocket integrado com sucesso em /api/ws e /.proxy/api/ws');
  return wss;
}
