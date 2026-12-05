import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { RoomManager } from '../roomServer';
import type { PersistedRoom, RoomStore } from '../roomStore';
import { config } from '../config';
import { issueRoomToken } from '../access';
import { getScreenUsage, resetScreenUsageForTests } from '../screenUsage';

vi.mock('../media/resolver', () => ({ warmUpMedia: vi.fn() }));

class MemoryStore implements RoomStore {
  rooms = new Map<string, PersistedRoom>();
  async save(room: PersistedRoom) {
    this.rooms.set(room.roomId, JSON.parse(JSON.stringify(room)));
  }
  async remove(roomId: string) {
    this.rooms.delete(roomId);
  }
  async loadAll() {
    return { rooms: Array.from(this.rooms.values()), closed: [] };
  }
}

class FakeSocket extends EventEmitter {
  readyState = 1;
  sent: any[] = [];
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
    this.emit('close');
  }
  of(type: string) {
    return this.sent.filter((m) => m.type === type);
  }
  last(type: string) {
    return this.of(type).at(-1);
  }
  clear() {
    this.sent = [];
  }
}
const asWs = (s: FakeSocket) => s as unknown as WebSocket;

let rm: RoomManager;
let store: MemoryStore;
const original = { ...config.screenShare };

const CAPTURE = '94ca9025-d329-422a-a15d-2d4cdf8051ec';
const ANOTHER_CAPTURE = '3ec4d681-704c-4157-80c3-4482ed428441';

const connect = (roomId: string, id: string, reconnect?: { accessToken?: string; resumeScreenCaptureId?: string }) => {
  const s = new FakeSocket();
  rm.handleClientMessage(asWs(s), JSON.stringify({ type: 'room:join', roomId, user: { id, username: id }, ...reconnect }));
  return s;
};
const send = (s: FakeSocket, msg: object) => rm.handleClientMessage(asWs(s), JSON.stringify(msg));

/** Sala com Host e `guests` espectadores; as mensagens da entrada já foram descartadas. */
function room(guests: number, roomId = 'TELA') {
  const host = connect(roomId, 'host');
  const viewers = Array.from({ length: guests }, (_, i) => connect(roomId, `g${i + 1}`));
  for (const s of [host, ...viewers]) s.clear();
  return { host, viewers, all: [host, ...viewers] };
}

beforeEach(() => {
  resetScreenUsageForTests();
  vi.useFakeTimers();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  Object.assign(config.screenShare, { enabled: true, relayUrl: 'https://relay.test', publishToken: 'P', subscribeToken: 'S', maxLive: 2 });
  store = new MemoryStore();
  rm = new RoomManager(store);
});
afterEach(() => {
  Object.assign(config.screenShare, original);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('transmissão de tela: iniciar, ao vivo, parar', () => {
  it('o Host inicia: todos recebem o estado e o room:state seguinte o traz', () => {
    const { host, viewers, all } = room(2);
    send(host, { type: 'screen:start', quality: '720p60', captureId: CAPTURE });
    for (const s of all) {
      expect(s.last('screen:state').screen).toMatchObject({ quality: '720p60', live: false, hostId: 'host' });
    }
    expect(viewers[0].last('screen:state').screen.path).toMatch(/^lunio\/TELA\/[0-9a-f]{32}$/);
    expect(rm.getRoomState(rm.getOrCreateRoom('TELA')).screen).toMatchObject({ quality: '720p60' });
  });

  it('não mexe no vídeo da sala', () => {
    const { host } = room(1);
    send(host, { type: 'media:set', media: { url: 'https://exemplo.test/a.mkv', title: 'Ep', duration: 100 } });
    const before = JSON.stringify(rm.getRoomState(rm.getOrCreateRoom('TELA')).media);
    send(host, { type: 'screen:start', quality: '1080p60', captureId: CAPTURE });
    const state = rm.getRoomState(rm.getOrCreateRoom('TELA'));
    expect(JSON.stringify(state.media)).toBe(before);
    expect(state.media).not.toBeNull();
  });

  it('recusa iniciar com um identificador de captura ausente ou inválido', () => {
    const { host } = room(0);
    for (const captureId of [undefined, 1, 'inválido', CAPTURE + '\n']) {
      send(host, { type: 'screen:start', quality: '720p30', captureId });
      expect(host.last('error')).toMatchObject({ code: 'screen_bad_capture' });
      expect(rm.getScreen('TELA')).toBeNull();
    }
  });

  it('segundo screen:start com a transmissão ativa dá screen_active e mantém o caminho', () => {
    const { host } = room(1);
    send(host, { type: 'screen:start', quality: '720p30', captureId: CAPTURE });
    const path = rm.getScreen('TELA')!.path;
    host.clear();
    send(host, { type: 'screen:start', quality: '1080p60', captureId: CAPTURE });
    expect(host.last('error').code).toBe('screen_active');
    expect(rm.getScreen('TELA')!.path).toBe(path);
  });

  it('qualidade fora da tabela ou ausente dá screen_bad_quality e não cria nada', () => {
    const { host } = room(0);
    send(host, { type: 'screen:start', quality: '1440p60', captureId: CAPTURE });
    expect(host.last('error').code).toBe('screen_bad_quality');
    host.clear();
    send(host, { type: 'screen:start' });
    expect(host.last('error').code).toBe('screen_bad_quality');
    expect(rm.getScreen('TELA')).toBeNull();
  });

  it('com a flag desligada dá screen_disabled', () => {
    config.screenShare.enabled = false;
    const { host } = room(0);
    send(host, { type: 'screen:start', quality: '720p30', captureId: CAPTURE });
    expect(host.last('error').code).toBe('screen_disabled');
    expect(rm.getScreen('TELA')).toBeNull();
  });

  it('respeita o limite de transmissões simultâneas (screen_busy)', () => {
    for (const id of ['A', 'B']) send(room(0, id).host, { type: 'screen:start', quality: '720p30', captureId: CAPTURE });
    const third = room(0, 'C').host;
    send(third, { type: 'screen:start', quality: '720p30', captureId: CAPTURE });
    expect(third.last('error').code).toBe('screen_busy');
    expect(rm.getScreen('C')).toBeNull();
  });

  it('screen:live marca ao vivo e entra na contagem; sem transmissão não faz nada', () => {
    const { host, viewers } = room(1);
    send(host, { type: 'screen:live' });
    expect(rm.getScreen('TELA')).toBeNull();
    expect(viewers[0].of('screen:state')).toHaveLength(0);

    send(host, { type: 'screen:start', quality: '1080p60', captureId: CAPTURE });
    expect(rm.getScreenStats().live).toBe(0);
    send(host, { type: 'screen:live' });
    expect(rm.getScreen('TELA')!.live).toBe(true);
    expect(rm.getScreenStats().live).toBe(1);
    expect(viewers[0].last('screen:state').screen.live).toBe(true);
  });

  it('quem não é Host não inicia, não marca ao vivo e não para (nada vaza)', () => {
    const { host, viewers: [guest, other] } = room(2);
    send(guest, { type: 'screen:start', quality: '720p30', captureId: CAPTURE });
    expect(rm.getScreen('TELA')).toBeNull();
    for (const s of [host, guest, other]) expect(s.of('screen:state')).toHaveLength(0);

    send(host, { type: 'screen:start', quality: '720p30', captureId: CAPTURE });
    for (const s of [host, guest, other]) s.clear();
    send(guest, { type: 'screen:live' });
    send(guest, { type: 'screen:stop' });
    expect(rm.getScreen('TELA')).toMatchObject({ live: false });
    for (const s of [host, guest, other]) expect(s.of('screen:state')).toHaveLength(0);
  });

  it('screen:stop encerra para todos e endScreen é idempotente', () => {
    const { host, viewers, all } = room(2);
    send(host, { type: 'screen:start', quality: '720p30', captureId: CAPTURE });
    send(host, { type: 'screen:live' });
    for (const s of all) s.clear();
    send(host, { type: 'screen:stop' });
    for (const s of all) expect(s.last('screen:state').screen).toBeNull();
    expect(rm.getScreen('TELA')).toBeNull();
    expect(rm.getScreenStats().live).toBe(0);

    for (const s of all) s.clear();
    rm.endScreen(rm.getOrCreateRoom('TELA'), 'stopped');
    for (const s of [host, ...viewers]) expect(s.of('screen:state')).toHaveLength(0);
  });

  it('quem entra depois recebe o room:state já com a transmissão', () => {
    const { host } = room(0);
    send(host, { type: 'screen:start', quality: '2160p30', captureId: CAPTURE });
    const late = connect('TELA', 'late');
    expect(late.last('room:state').state.screen).toMatchObject({ quality: '2160p30' });
  });

  it('a transmissão não vai para o que o Redis guarda', async () => {
    const { host } = room(0);
    send(host, { type: 'screen:start', quality: '720p30', captureId: CAPTURE });
    send(host, { type: 'media:set', media: { url: 'https://exemplo.test/a.mkv', title: 'Ep', duration: 100 } });
    await vi.advanceTimersByTimeAsync(1000);
    const saved = store.rooms.get('TELA');
    expect(saved).toBeDefined();
    expect(JSON.stringify(saved)).not.toContain('screen');
    expect(JSON.stringify(saved)).not.toContain('lunio/TELA');
  });
});

describe('transmissão de tela: chave, rotação e fim automático', () => {
  const KEY = Buffer.alloc(32, 7).toString('base64');
  const KEY2 = Buffer.alloc(32, 9).toString('base64');

  /** Sala com a transmissão já iniciada e a época 1 enviada pelo Host. */
  function streaming(guests: number) {
    const r = room(guests);
    send(r.host, { type: 'screen:start', quality: '1080p60', captureId: CAPTURE });
    send(r.host, { type: 'screen:key', epoch: 1, key: KEY });
    for (const s of r.all) s.clear();
    return r;
  }

  it('repassa a chave aos espectadores e não devolve ao Host', () => {
    const { host, viewers } = room(2);
    send(host, { type: 'screen:start', quality: '1080p60', captureId: CAPTURE });
    send(host, { type: 'screen:key', epoch: 1, key: KEY });
    for (const v of viewers) expect(v.last('screen:key')).toEqual({ type: 'screen:key', epoch: 1, key: KEY });
    expect(host.of('screen:key')).toHaveLength(0);
  });

  it('a chave não aparece em room:state, screen:state nem no console', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { host, viewers, all } = room(1);
    send(host, { type: 'screen:start', quality: '1080p60', captureId: CAPTURE });
    send(host, { type: 'screen:key', epoch: 1, key: KEY });
    send(host, { type: 'screen:live' });
    connect('TELA', 'late');
    const states = all.flatMap((s) => [...s.of('room:state'), ...s.of('screen:state')]);
    expect(states.length).toBeGreaterThan(0);
    expect(JSON.stringify(states)).not.toContain(KEY);
    expect(JSON.stringify(states)).not.toContain(CAPTURE);
    expect(JSON.stringify(rm.getRoomState(rm.getOrCreateRoom('TELA')))).not.toContain(KEY);
    const logged = [console.log, console.warn, console.error].flatMap((fn) => vi.mocked(fn).mock.calls);
    expect(JSON.stringify(logged)).not.toContain(KEY);
    expect(JSON.stringify(logged)).not.toContain(CAPTURE);
    expect(viewers[0].last('screen:key').key).toBe(KEY); // o canal certo continua funcionando
  });

  it('quem entra depois recebe a chave atual; o Host que reconecta não', () => {
    const { host } = streaming(0);
    const late = connect('TELA', 'late');
    expect(late.last('screen:key')).toEqual({ type: 'screen:key', epoch: 1, key: KEY });
    expect(late.sent.findIndex((m) => m.type === 'screen:key')).toBeGreaterThan(late.sent.findIndex((m) => m.type === 'room:state'));

    send(host, { type: 'screen:live' });
    rm.handleLeave(asWs(host));
    const back = connect('TELA', 'host', {
      accessToken: issueRoomToken('TELA', 'host'),
      resumeScreenCaptureId: CAPTURE,
    });
    expect(back.last('room:state').state.screen).toMatchObject({ live: true });
    expect(back.of('screen:key')).toHaveLength(0);
  });

  it('ignora chave ruim, época que volta atrás e chave diferente na mesma época', () => {
    const { host, viewers: [v] } = streaming(1);
    const bad = [
      { epoch: 2, key: Buffer.alloc(31, 1).toString('base64') },
      { epoch: 0, key: KEY2 },
      { epoch: 2, key: 123 },
      { epoch: 1, key: KEY2 },
    ];
    for (const b of bad) send(host, { type: 'screen:key', ...b });
    expect(v.of('screen:key')).toHaveLength(0);
    send(host, { type: 'screen:key', epoch: 3, key: KEY2 });
    expect(v.last('screen:key')).toEqual({ type: 'screen:key', epoch: 3, key: KEY2 });
    v.clear();
    send(host, { type: 'screen:key', epoch: 2, key: KEY }); // época menor que a atual (3)
    expect(v.of('screen:key')).toHaveLength(0);
  });

  it('ignora chave e uso de quem não é o Host', () => {
    const { viewers: [a, b] } = streaming(2);
    send(a, { type: 'screen:key', epoch: 5, key: KEY2 });
    send(a, { type: 'screen:usage', bytes: 1000 });
    expect(b.of('screen:key')).toHaveLength(0);
    const late = connect('TELA', 'late');
    expect(late.last('screen:key').epoch).toBe(1);
  });

  it('expulsar ou banir pede a rotação (uma só em 500 ms) e o expulso não recebe a época nova', () => {
    const { host, viewers: [a, b, c] } = streaming(3);
    send(host, { type: 'room:kick', targetUserId: 'g1' });
    send(host, { type: 'room:ban', targetUserId: 'g2' });
    expect(host.of('screen:rotate_key')).toHaveLength(0);
    vi.advanceTimersByTime(500);
    expect(host.of('screen:rotate_key')).toHaveLength(1);

    a.clear();
    b.clear();
    send(host, { type: 'screen:key', epoch: 2, key: KEY2 });
    expect(c.last('screen:key')).toEqual({ type: 'screen:key', epoch: 2, key: KEY2 });
    expect(a.of('screen:key')).toHaveLength(0);
    expect(b.of('screen:key')).toHaveLength(0);
  });

  it('espectador que sai de vez faz o Host receber o pedido de rotação', () => {
    const { host, viewers: [a] } = streaming(2);
    send(a, { type: 'room:leave' });
    vi.advanceTimersByTime(4000);
    vi.advanceTimersByTime(500);
    expect(host.of('screen:rotate_key')).toHaveLength(1);
  });

  it('trocar o Host encerra a transmissão e o novo Host não a herda', () => {
    const { host, viewers: [a], all } = streaming(1);
    send(host, { type: 'room:transfer_host', newHostId: 'g1' });
    for (const s of all) expect(s.last('screen:state').screen).toBeNull();
    expect(rm.getScreen('TELA')).toBeNull();
    send(a, { type: 'screen:key', epoch: 9, key: KEY2 });
    expect(host.of('screen:key')).toHaveLength(0);
  });

  it('passar o controle para si mesmo não encerra a transmissão', () => {
    const { host } = streaming(1);
    send(host, { type: 'room:transfer_host', newHostId: 'host' });
    expect(rm.getScreen('TELA')).not.toBeNull();
  });

  it('o Host sair de vez encerra a transmissão para quem fica', () => {
    const { host, viewers: [a] } = streaming(1);
    send(host, { type: 'screen:live' });
    expect(rm.getScreenStats().live).toBe(1);
    rm.handleLeave(asWs(host));
    vi.advanceTimersByTime(30_000);
    expect(a.last('screen:state').screen).toBeNull();
    expect(rm.getScreenStats().live).toBe(0);
  });

  it('sala que esvazia e fecha não deixa transmissão nem timer pendurado', () => {
    const { host, viewers: [a] } = streaming(1);
    send(a, { type: 'room:leave' });
    vi.advanceTimersByTime(4000); // pedido de rotação agendado (500 ms)
    rm.handleLeave(asWs(host));
    vi.advanceTimersByTime(30_000);
    expect(rm.getScreen('TELA')).toBeNull();
    expect(rm.getRoomInfo('TELA').exists).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('transmissão de tela: medidor de uso', () => {
  it('conta o que o Host relata (delta) vezes os espectadores presentes', () => {
    const { host } = room(2);
    send(host, { type: 'screen:start', quality: '1080p60', captureId: CAPTURE });
    send(host, { type: 'screen:usage', bytes: 400 });
    expect(getScreenUsage()).toMatchObject({ hostBytes: 400, estimatedEgressBytes: 800 });
    send(host, { type: 'screen:usage', bytes: 1000 });
    expect(getScreenUsage()).toMatchObject({ hostBytes: 1000, estimatedEgressBytes: 2000 });
  });

  it('ignora contador que volta atrás, valor absurdo, lixo e quem não é o Host', () => {
    const { host, viewers: [a] } = room(2);
    send(host, { type: 'screen:start', quality: '1080p60', captureId: CAPTURE });
    send(host, { type: 'screen:usage', bytes: 1000 });
    send(host, { type: 'screen:usage', bytes: 500 });
    send(host, { type: 'screen:usage', bytes: 1e15 });
    send(host, { type: 'screen:usage', bytes: 'muito' });
    send(host, { type: 'screen:usage' });
    send(a, { type: 'screen:usage', bytes: 5000 });
    expect(getScreenUsage().hostBytes).toBe(1000);
    send(host, { type: 'screen:usage', bytes: 1200 }); // o contador guardado não foi corrompido
    expect(getScreenUsage().hostBytes).toBe(1200);
  });

  it('sem transmissão não conta nada', () => {
    const { host } = room(1);
    send(host, { type: 'screen:usage', bytes: 1000 });
    expect(getScreenUsage().hostBytes).toBe(0);
  });
});

describe('transmissão de tela: reconexão do Host', () => {
  it('mantém a transmissão quando alguém entra antes de o Host reconectar', () => {
    const { host, viewers: [a] } = room(1);
    send(host, { type: 'screen:start', quality: '1080p60', captureId: CAPTURE });
    send(host, { type: 'screen:live' });
    a.clear();

    rm.handleLeave(asWs(host));
    vi.advanceTimersByTime(10_000);
    const late = connect('TELA', 'late');
    expect(late.last('room:state').state.hostId).toBe('host');
    const back = connect('TELA', 'host', {
      accessToken: issueRoomToken('TELA', 'host'),
      resumeScreenCaptureId: CAPTURE,
    });

    expect(rm.isScreenBroadcaster('TELA', 'host')).toBe(true);
    expect(back.last('room:state').state.screen).toMatchObject({ hostId: 'host' });
    expect(a.of('screen:state')).toHaveLength(0);
    expect(rm.getScreenStats().live).toBe(1);
  });

  it.each([
    ['sem identificador depois da queda', undefined, true],
    ['com outro identificador depois da queda', ANOTHER_CAPTURE, true],
    ['sem identificador com o socket antigo ainda registrado', undefined, false],
    ['com outro identificador com o socket antigo ainda registrado', ANOTHER_CAPTURE, false],
  ] as const)('encerra a captura órfã %s sem trocar o Host', (_case, resumeScreenCaptureId, pending) => {
    const { host, viewers: [viewer] } = streamingRoom(1);
    host.close();
    if (pending) rm.handleLeave(asWs(host));

    const back = connect('TELA', 'host', { accessToken: issueRoomToken('TELA', 'host'), resumeScreenCaptureId });

    expect(back.of('room:state')[0]).toMatchObject({
      assignedUserId: 'host',
      state: { hostId: 'host', screen: null },
    });
    rm.handleLeave(asWs(host)); // fechamento tardio após substituir o socket
    vi.advanceTimersByTime(30_000);
    expect(viewer.of('screen:state')).toEqual([{ type: 'screen:state', screen: null }]);
    expect(rm.isHostMember('TELA', 'host')).toBe(true);
  });

  it('preserva o Host quando o join do reload chega antes do close do socket anterior', async () => {
    const { host, viewers: [viewer] } = streamingRoom(1);
    host.on('close', () => rm.handleLeave(asWs(host)));
    const reload = new FakeSocket();

    const joined = send(reload, {
      type: 'room:join',
      roomId: 'TELA',
      accessToken: issueRoomToken('TELA', 'host'),
      user: { id: 'host', username: 'host' },
    });
    expect(host.readyState).toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(host.listenerCount('close')).toBe(2);
    expect(reload.of('room:state')).toHaveLength(0);
    expect(viewer.of('screen:state')).toHaveLength(0);

    host.close();
    await joined;
    expect(reload.last('room:state')).toMatchObject({
      assignedUserId: 'host',
      state: { hostId: 'host', screen: null },
    });
    expect(viewer.of('screen:state')).toEqual([{ type: 'screen:state', screen: null }]);
    vi.advanceTimersByTime(30_000);
    expect(rm.isHostMember('TELA', 'host')).toBe(true);
  });

  it('uma segunda aba com o mesmo token não derruba um publicador cujo socket continua aberto', async () => {
    const { host, viewers: [viewer] } = streamingRoom(1);
    const tab = new FakeSocket();

    const joined = send(tab, {
      type: 'room:join',
      roomId: 'TELA',
      accessToken: issueRoomToken('TELA', 'host'),
      user: { id: 'host', username: 'host' },
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await joined;

    expect(tab.last('room:state').assignedUserId).not.toBe('host');
    expect(tab.last('room:state').state).toMatchObject({ hostId: 'host', screen: { live: true } });
    expect(host.readyState).toBe(1);
    expect(viewer.of('screen:state')).toHaveLength(0);
    expect(host.listenerCount('close')).toBe(0);
  });

  it.each([1, 2, 3])('preserva a captura ao substituir o socket registrado no estado %i', (readyState) => {
    const { host, viewers: [viewer] } = streamingRoom(1);
    const originalScreen = rm.getScreen('TELA');
    host.readyState = readyState;

    const back = connect('TELA', 'host', {
      accessToken: issueRoomToken('TELA', 'host'),
      resumeScreenCaptureId: CAPTURE,
    });
    rm.handleLeave(asWs(host));
    vi.advanceTimersByTime(30_000);

    expect(back.last('room:state')).toMatchObject({ assignedUserId: 'host', state: { screen: originalScreen } });
    expect(rm.getScreen('TELA')).toEqual(originalScreen);
    expect(viewer.of('screen:state')).toHaveLength(0);
  });

  it('encerra uma captura que ainda estava no seletor mesmo com o identificador correto', () => {
    const { host, viewers: [viewer] } = room(1);
    send(host, { type: 'screen:start', quality: '720p30', captureId: CAPTURE });
    viewer.clear();
    rm.handleLeave(asWs(host));
    const back = connect('TELA', 'host', {
      accessToken: issueRoomToken('TELA', 'host'),
      resumeScreenCaptureId: CAPTURE,
    });

    expect(back.last('room:state').state.screen).toBeNull();
    expect(viewer.of('screen:state')).toEqual([{ type: 'screen:state', screen: null }]);
  });

  it.each([true, false])('dá outro ID à aba sem o token do publicador (saída pendente: %s)', (pending) => {
    const { host, viewers: [viewer] } = streamingRoom(1);
    host.close();
    if (pending) rm.handleLeave(asWs(host));

    const tab = connect('TELA', 'host', { resumeScreenCaptureId: CAPTURE });
    expect(tab.last('room:state')).toMatchObject({ state: { hostId: 'host', screen: { live: true } } });
    expect(tab.last('room:state').assignedUserId).not.toBe('host');

    const back = connect('TELA', 'host', {
      accessToken: issueRoomToken('TELA', 'host'),
      resumeScreenCaptureId: CAPTURE,
    });
    expect(back.last('room:state')).toMatchObject({ assignedUserId: 'host', state: { screen: { live: true } } });
    expect(viewer.of('screen:state')).toHaveLength(0);
  });

  it('reconhece pelo token um Host que recebeu sufixo de aba antes de recarregar', () => {
    const { host } = room(0);
    const tab = connect('TELA', 'host');
    const { assignedUserId, accessToken } = tab.last('room:state');
    send(host, { type: 'room:transfer_host', newHostId: assignedUserId });
    send(tab, { type: 'screen:start', quality: '720p30', captureId: CAPTURE });
    send(tab, { type: 'screen:live' });
    host.clear();
    tab.close();
    rm.handleLeave(asWs(tab));

    const reload = connect('TELA', 'host', { accessToken });
    expect(reload.last('room:state')).toMatchObject({
      assignedUserId,
      state: { hostId: assignedUserId, screen: null },
    });
    expect(host.of('screen:state')).toEqual([{ type: 'screen:state', screen: null }]);
  });

  it('ao retomar, atualiza assinantes e entrega rotação pendente até o Host enviar a chave', () => {
    const { host, viewers: [a, b] } = streamingRoom(2);
    send(host, { type: 'screen:key', epoch: 1, key: Buffer.alloc(32, 1).toString('base64') });
    send(a, { type: 'screen:watching', watching: true });
    const resume = () => connect('TELA', 'host', {
      accessToken: issueRoomToken('TELA', 'host'),
      resumeScreenCaptureId: CAPTURE,
    });
    const drop = (socket: FakeSocket) => {
      socket.close();
      rm.handleLeave(asWs(socket));
    };

    drop(host);
    send(a, { type: 'room:leave' });
    send(b, { type: 'screen:watching', watching: true });
    vi.advanceTimersByTime(500);
    const returned = resume();
    expect(returned.last('screen:viewers')).toEqual({
      type: 'screen:viewers', viewers: [{ id: 'g2', username: 'g2' }],
    });
    expect(returned.of('screen:rotate_key')).toHaveLength(1);
    drop(returned);

    const retry = resume();
    expect(retry.of('screen:rotate_key')).toHaveLength(1);
    send(retry, { type: 'screen:key', epoch: 2, key: Buffer.alloc(32, 2).toString('base64') });
    drop(retry);
    expect(resume().of('screen:rotate_key')).toHaveLength(0);
  });

  it('outro membro e uma aba simultânea com a identidade do Host não encerram a captura', () => {
    const { viewers: [viewer] } = streamingRoom(1);
    const accessToken = issueRoomToken('TELA', 'host');
    const guest = connect('TELA', 'late', { accessToken, resumeScreenCaptureId: CAPTURE });
    const tab = connect('TELA', 'host', { accessToken, resumeScreenCaptureId: ANOTHER_CAPTURE });

    expect(guest.last('room:state').state.screen).toMatchObject({ hostId: 'host', live: true });
    expect(tab.last('room:state').assignedUserId).not.toBe('host');
    expect(viewer.of('screen:state')).toHaveLength(0);
    expect(rm.isScreenBroadcaster('TELA', 'host')).toBe(true);
  });
});

describe('transmissão de tela: quem está assistindo', () => {
  function live(guests: number) {
    const r = room(guests);
    send(r.host, { type: 'screen:start', quality: '720p30', captureId: CAPTURE });
    send(r.host, { type: 'screen:live' });
    for (const s of r.all) s.clear();
    return r;
  }
  const names = (m: any) => (m?.viewers ?? []).map((v: any) => v.username).sort();

  it('o Host recebe a lista quando alguém começa e quando para de assistir; os outros não recebem nada', () => {
    const { host, viewers: [a, b] } = live(2);
    send(a, { type: 'screen:watching', watching: true });
    expect(names(host.last('screen:viewers'))).toEqual(['g1']);
    send(b, { type: 'screen:watching', watching: true });
    expect(names(host.last('screen:viewers'))).toEqual(['g1', 'g2']);
    send(a, { type: 'screen:watching', watching: false });
    expect(names(host.last('screen:viewers'))).toEqual(['g2']);
    expect(a.of('screen:viewers')).toHaveLength(0);
    expect(b.of('screen:viewers')).toHaveLength(0);
  });

  it('repetir o mesmo estado não reenvia a lista', () => {
    const { host, viewers: [a] } = live(1);
    send(a, { type: 'screen:watching', watching: true });
    send(a, { type: 'screen:watching', watching: true });
    send(a, { type: 'screen:watching', watching: false });
    send(a, { type: 'screen:watching', watching: false });
    expect(host.of('screen:viewers')).toHaveLength(2);
  });

  it('a mesma pessoa em duas abas conta uma vez, e o Host (ou a aba dele) nunca conta', () => {
    const { host, viewers: [a] } = live(1);
    const tabOfA = connect('TELA', 'g1'); // segunda aba da mesma pessoa
    const tabOfHost = connect('TELA', 'host');
    send(a, { type: 'screen:watching', watching: true });
    send(tabOfA, { type: 'screen:watching', watching: true });
    send(tabOfHost, { type: 'screen:watching', watching: true });
    send(host, { type: 'screen:watching', watching: true });
    expect(names(host.last('screen:viewers'))).toEqual(['g1']);
  });

  it('expulsar, banir ou a pessoa sair de vez a tira da lista', () => {
    const { host, viewers: [a, b, c] } = live(3);
    for (const v of [a, b, c]) send(v, { type: 'screen:watching', watching: true });
    send(host, { type: 'room:kick', targetUserId: 'g1' });
    expect(names(host.last('screen:viewers'))).toEqual(['g2', 'g3']);
    send(host, { type: 'room:ban', targetUserId: 'g2' });
    expect(names(host.last('screen:viewers'))).toEqual(['g3']);
    send(c, { type: 'room:leave' });
    vi.advanceTimersByTime(4000);
    expect(names(host.last('screen:viewers'))).toEqual([]);
  });

  it('ao acabar a transmissão a lista some, e uma nova começa vazia', () => {
    const { host, viewers: [a] } = live(1);
    send(a, { type: 'screen:watching', watching: true });
    send(host, { type: 'screen:stop' });
    host.clear();
    send(host, { type: 'screen:start', quality: '720p30', captureId: CAPTURE });
    send(host, { type: 'screen:live' });
    const b = connect('TELA', 'late');
    send(b, { type: 'screen:watching', watching: true });
    expect(names(host.last('screen:viewers'))).toEqual(['late']);
  });

  it('entradas ruins e fora de hora são ignoradas', () => {
    const { host, viewers: [a] } = live(1);
    send(a, { type: 'screen:watching', watching: 'sim' });
    send(a, { type: 'screen:watching' });
    expect(host.of('screen:viewers')).toHaveLength(0);

    // sem transmissão ao vivo (só iniciada): ninguém assiste ainda
    const other = room(1, 'OUTRA');
    send(other.host, { type: 'screen:start', quality: '720p30', captureId: CAPTURE });
    send(other.viewers[0], { type: 'screen:watching', watching: true });
    expect(other.host.of('screen:viewers')).toHaveLength(0);
    // sem transmissão nenhuma
    const none = room(1, 'NENHUMA');
    send(none.viewers[0], { type: 'screen:watching', watching: true });
    expect(none.host.of('screen:viewers')).toHaveLength(0);
  });
});

describe('transmissão de tela: mudar a qualidade com a transmissão no ar', () => {
  function live() {
    const r = room(2);
    send(r.host, { type: 'screen:start', quality: '1080p60', captureId: CAPTURE });
    send(r.host, { type: 'screen:live' });
    for (const s of r.all) s.clear();
    return r;
  }

  it('o Host muda a qualidade e todos recebem o estado novo, sem perder o resto da transmissão', () => {
    const { host, all } = live();
    const before = rm.getScreen('TELA')!;
    send(host, { type: 'screen:quality', quality: '720p30' });
    const now = rm.getScreen('TELA')!;
    expect(now.quality).toBe('720p30');
    expect(now).toMatchObject({ sessionId: before.sessionId, path: before.path, live: true });
    for (const s of all) expect(s.last('screen:state').screen).toMatchObject({ quality: '720p30', live: true });
  });

  it('qualidade fora da tabela, ausente ou igual à atual não muda nem avisa ninguém', () => {
    const { host, all } = live();
    send(host, { type: 'screen:quality', quality: '1440p60' });
    send(host, { type: 'screen:quality' });
    send(host, { type: 'screen:quality', quality: '1080p60' });
    expect(rm.getScreen('TELA')!.quality).toBe('1080p60');
    for (const s of all) expect(s.of('screen:state')).toHaveLength(0);
  });

  it('quem não é o Host da transmissão não muda a qualidade, e sem transmissão nada acontece', () => {
    const { viewers: [a], all } = live();
    send(a, { type: 'screen:quality', quality: '720p30' });
    expect(rm.getScreen('TELA')!.quality).toBe('1080p60');
    for (const s of all) expect(s.of('screen:state')).toHaveLength(0);

    const none = room(1, 'SEMTELA');
    send(none.host, { type: 'screen:quality', quality: '720p30' });
    expect(none.host.of('screen:state')).toHaveLength(0);
  });
});

describe('transmissão de tela: rotação ao remover espectadores', () => {
  it('expulsar ou banir pede a rotação uma vez mesmo após a janela de reconexão', () => {
    const { host } = streamingRoom(2);
    send(host, { type: 'room:kick', targetUserId: 'g1' });
    vi.advanceTimersByTime(500);
    expect(host.of('screen:rotate_key')).toHaveLength(1);
    send(host, { type: 'room:ban', targetUserId: 'g2' });
    vi.advanceTimersByTime(500);
    expect(host.of('screen:rotate_key')).toHaveLength(2);
    vi.advanceTimersByTime(30_000);
    expect(host.of('screen:rotate_key')).toHaveLength(2);
  });

  it('saída explícita remove o membro na hora e gira a chave após o atraso de 500 ms', () => {
    const { host, viewers: [a] } = streamingRoom(1);
    send(a, { type: 'room:leave' });
    expect(rm.isMember('TELA', 'g1')).toBe(false);
    vi.advanceTimersByTime(499);
    expect(host.of('screen:rotate_key')).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(host.of('screen:rotate_key')).toHaveLength(1);
    rm.handleLeave(asWs(a));
    vi.advanceTimersByTime(30_000);
    expect(host.of('screen:rotate_key')).toHaveLength(1);
  });

  it('não gira a chave se o espectador reconectar aos 29.999 ms', () => {
    const { host, viewers: [a] } = streamingRoom(1);
    a.close();
    rm.handleLeave(asWs(a));
    vi.advanceTimersByTime(29_999);
    expect(rm.isMember('TELA', 'g1')).toBe(true);
    expect(host.of('chat:message')).toHaveLength(0);
    expect(host.of('screen:rotate_key')).toHaveLength(0);

    connect('TELA', 'g1');
    vi.advanceTimersByTime(501);
    expect(rm.isMember('TELA', 'g1')).toBe(true);
    expect(host.of('chat:message')).toHaveLength(0);
    expect(host.of('screen:rotate_key')).toHaveLength(0);
  });

  it('remove o espectador aos 30.000 ms e gira a chave uma única vez', () => {
    const { host, viewers: [a] } = streamingRoom(1);
    a.close();
    rm.handleLeave(asWs(a));
    vi.advanceTimersByTime(29_999);
    expect(rm.isMember('TELA', 'g1')).toBe(true);
    expect(host.of('chat:message')).toHaveLength(0);
    expect(host.of('screen:rotate_key')).toHaveLength(0);

    vi.advanceTimersByTime(1);
    expect(rm.isMember('TELA', 'g1')).toBe(false);
    expect(host.of('chat:message').map((m) => m.message.text)).toEqual(['g1 saiu da sala.']);
    vi.advanceTimersByTime(499);
    expect(host.of('screen:rotate_key')).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(host.of('screen:rotate_key')).toHaveLength(1);
    vi.advanceTimersByTime(30_000);
    expect(host.of('screen:rotate_key')).toHaveLength(1);
  });
});

function streamingRoom(guests: number) {
  const r = room(guests);
  send(r.host, { type: 'screen:start', quality: '720p30', captureId: CAPTURE });
  send(r.host, { type: 'screen:live' });
  for (const s of r.all) s.clear();
  return r;
}

describe('transmissão de tela: status dos membros', () => {
  const flag = (s: FakeSocket, id: string) => s.last('members:update')?.members.find((m: any) => m.id === id)?.watchingScreen === true;

  it('quem está assistindo aparece como tal na lista de membros de todos, e some ao parar', () => {
    const { host, viewers: [a, b] } = streamingRoom(2);
    send(a, { type: 'screen:watching', watching: true });
    for (const s of [host, a, b]) {
      expect(flag(s, 'g1')).toBe(true);
      expect(flag(s, 'g2')).toBe(false);
    }
    expect(rm.getRoomState(rm.getOrCreateRoom('TELA')).members.find((m) => m.id === 'g1')?.watchingScreen).toBe(true);
    send(a, { type: 'screen:watching', watching: false });
    expect(flag(host, 'g1')).toBe(false);
  });

  it('expulsar e o fim da transmissão também limpam o status', () => {
    const { host, viewers: [a, b] } = streamingRoom(2);
    send(a, { type: 'screen:watching', watching: true });
    send(b, { type: 'screen:watching', watching: true });
    send(host, { type: 'room:kick', targetUserId: 'g1' });
    expect(flag(host, 'g2')).toBe(true);
    send(host, { type: 'screen:stop' });
    expect(flag(host, 'g2')).toBe(false);
    expect(flag(b, 'g2')).toBe(false);
  });
});
