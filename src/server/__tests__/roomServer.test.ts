import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { RoomManager } from '../roomServer';
import { warmUpMedia } from '../media/resolver';
import { verifyToken } from '../access';
import { linkIdFor } from '../links';

// O aquecimento do link faz rede de verdade; aqui só interessa que foi pedido
vi.mock('../media/resolver', () => ({ warmUpMedia: vi.fn() }));

/** WebSocket falso: guarda o que o servidor enviou e o código com que fechou. */
class FakeSocket {
  readyState = 1; // WebSocket.OPEN
  sent: any[] = [];
  closeCode: number | null = null;
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close(code?: number) {
    this.closeCode = code ?? 1000;
    this.readyState = 3;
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

function connect(roomId: string, id: string, username = id) {
  const s = new FakeSocket();
  rm.handleClientMessage(asWs(s), JSON.stringify({ type: 'room:join', roomId, user: { id, username } }));
  return s;
}
const send = (s: FakeSocket, msg: object) => rm.handleClientMessage(asWs(s), JSON.stringify(msg));
const stateOf = (roomId: string) => rm.getRoomState(rm.getOrCreateRoom(roomId));

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  rm = new RoomManager();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('fila (playlist)', () => {
  const item = (n: number) => ({ type: 'playlist:add', url: `https://exemplo.test/ep${n}.mkv`, title: `Ep ${n}` });

  it('Host adiciona direto e aprova pedido de espectador; o estado da sala traz a fila na ordem', () => {
    const host = connect('FILA1', 'h', 'Host');
    const guest = connect('FILA1', 'g', 'Gui');
    send(host, item(1));
    send(guest, { ...item(2), type: 'request:add' });
    send(host, { type: 'request:approve', itemId: stateOf('FILA1').requests![0].id });
    const list = stateOf('FILA1').playlist!;
    expect(list.map((i) => i.title)).toEqual(['Ep 1', 'Ep 2']);
    expect(list[1]).toMatchObject({ addedById: 'g', addedBy: 'Gui' });
    expect(guest.last('playlist:update').playlist).toHaveLength(2);
  });

  it('recusa link inválido e limita o tamanho da fila', () => {
    const host = connect('FILA2', 'h');
    send(host, { type: 'playlist:add', url: 'javascript:alert(1)', title: 'x' });
    send(host, { type: 'playlist:add', url: 'file:///etc/passwd', title: 'x' });
    expect(stateOf('FILA2').playlist).toHaveLength(0);
    for (let i = 0; i < 60; i++) send(host, item(i));
    expect(stateOf('FILA2').playlist).toHaveLength(50);
  });

  it('só o Host reordena e toca; o espectador só remove o que ele mesmo adicionou', () => {
    const host = connect('FILA3', 'h');
    const guest = connect('FILA3', 'g');
    send(host, item(1));
    send(guest, { ...item(2), type: 'request:add' });
    send(host, { type: 'request:approve', itemId: stateOf('FILA3').requests![0].id });
    const [a, b] = stateOf('FILA3').playlist!;
    send(guest, { type: 'playlist:move', itemId: b.id, direction: 'up' });
    send(guest, { type: 'playlist:take', itemId: a.id });
    send(guest, { type: 'playlist:remove', itemId: a.id });
    expect(stateOf('FILA3').playlist!.map((i) => i.id)).toEqual([a.id, b.id]);

    send(host, { type: 'playlist:move', itemId: b.id, direction: 'up' });
    expect(stateOf('FILA3').playlist!.map((i) => i.id)).toEqual([b.id, a.id]);

    send(guest, { type: 'playlist:remove', itemId: b.id });
    expect(stateOf('FILA3').playlist!.map((i) => i.id)).toEqual([a.id]);
  });

  it('trocar a mídia apaga o envio anterior da sala, mas não o que a fila ainda usa', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { UPLOAD_DIR, UPLOAD_META } = await import('../media/uploads');
    const ids = ['a1a1a1a1a1a1a1a1', 'b2b2b2b2b2b2b2b2', 'c3c3c3c3c3c3c3c3'];
    for (const id of ids) {
      fs.mkdirSync(path.join(UPLOAD_DIR, id), { recursive: true });
      fs.writeFileSync(path.join(UPLOAD_DIR, id, 'v.mp4'), 'x');
      fs.writeFileSync(path.join(UPLOAD_DIR, id, UPLOAD_META), JSON.stringify({ roomId: 'ENVIO1', createdAt: Date.now() }));
    }
    const exists = (id: string) => fs.existsSync(path.join(UPLOAD_DIR, id));
    try {
      const host = connect('ENVIO1', 'h');
      const media = (id: string) => ({ type: 'media:set', media: { url: `/api/uploads/${id}/v.mp4`, title: id, duration: 10 }, initialPosition: 0 });
      send(host, { type: 'playlist:add', url: `https://exemplo.test/api/uploads/${ids[2]}/v.mp4`, title: 'na fila' });

      send(host, media(ids[0])); // toca A: B sobra e sai; C está na fila e fica
      expect([exists(ids[0]), exists(ids[1]), exists(ids[2])]).toEqual([true, false, true]);

      send(host, { type: 'media:set', media: { url: 'https://exemplo.test/outro.mkv', title: 'x', duration: 10 }, initialPosition: 0 });
      expect([exists(ids[0]), exists(ids[2])]).toEqual([false, true]); // A saiu; C continua (fila)
    } finally {
      for (const id of ids) fs.rmSync(path.join(UPLOAD_DIR, id), { recursive: true, force: true });
    }
  });

  it('arrastar: o Host leva o item direto para a posição (e posição inválida é ignorada)', () => {
    const host = connect('FILA5', 'h');
    const guest = connect('FILA5', 'g');
    for (let i = 1; i <= 4; i++) send(host, item(i));
    const [a, b, c, d] = stateOf('FILA5').playlist!;
    send(host, { type: 'playlist:move', itemId: a.id, toIndex: 2 });
    expect(stateOf('FILA5').playlist!.map((i) => i.id)).toEqual([b.id, c.id, a.id, d.id]);
    send(host, { type: 'playlist:move', itemId: d.id, toIndex: 0 });
    expect(stateOf('FILA5').playlist!.map((i) => i.id)).toEqual([d.id, b.id, c.id, a.id]);
    send(host, { type: 'playlist:move', itemId: d.id, toIndex: 9 });
    send(host, { type: 'playlist:move', itemId: d.id, toIndex: -1 });
    send(host, { type: 'playlist:move', itemId: d.id, toIndex: 1.5 as number });
    send(guest, { type: 'playlist:move', itemId: a.id, toIndex: 0 });
    expect(stateOf('FILA5').playlist!.map((i) => i.id)).toEqual([d.id, b.id, c.id, a.id]);
  });

  it('o mesmo link não entra duas vezes na fila (nem com espaço ou #fragmento a mais)', () => {
    const host = connect('FILA6', 'h');
    send(host, item(1));
    send(host, item(1));
    send(host, { ...item(1), url: ' https://exemplo.test/ep1.mkv#x ' });
    expect(stateOf('FILA6').playlist).toHaveLength(1);
    send(host, item(2));
    expect(stateOf('FILA6').playlist).toHaveLength(2);
  });

  it('adicionar aquece o link; remover avisa no chat', () => {
    const host = connect('FILA7', 'h');
    const guest = connect('FILA7', 'g');
    vi.mocked(warmUpMedia).mockClear();
    send(host, item(1));
    expect(warmUpMedia).toHaveBeenCalledWith('https://exemplo.test/ep1.mkv');
    send(host, { type: 'playlist:add', url: 'https://www.youtube.com/watch?v=abc', title: 'YT', mimeType: 'video/youtube' });
    expect(warmUpMedia).toHaveBeenCalledTimes(1); // YouTube não passa pelo resolvedor

    const [a] = stateOf('FILA7').playlist!;
    send(host, { type: 'playlist:remove', itemId: a.id });
    expect(guest.of('chat:message').some((m) => m.message.text.includes('removeu da fila: "Ep 1"'))).toBe(true);
  });

  it('o Host toca um item: ele sai da fila', () => {
    const host = connect('FILA4', 'h');
    send(host, item(1));
    send(host, item(2));
    const [a] = stateOf('FILA4').playlist!;
    send(host, { type: 'playlist:take', itemId: a.id });
    expect(stateOf('FILA4').playlist!.map((i) => i.title)).toEqual(['Ep 2']);
  });
});

describe('entrar e sair', () => {
  it('o primeiro a entrar vira Host e recebe o estado e um token de sessão', () => {
    const host = connect('SALA1', 'u1', 'Ana');
    const state = host.last('room:state');
    expect(state.state.hostId).toBe('u1');
    expect(state.state.members).toHaveLength(1);
    expect(state.state.members[0]).toMatchObject({ id: 'u1', username: 'Ana', isHost: true });
    expect(verifyToken(state.accessToken)).toMatchObject({ k: 'room', r: 'SALA1', u: 'u1' });
  });

  it('o segundo entra como espectador e o Host é avisado', () => {
    const host = connect('SALA1', 'u1');
    host.clear();
    const guest = connect('SALA1', 'u2', 'Bia');
    expect(guest.last('room:state').state.hostId).toBe('u1');
    expect(host.last('members:update').members.map((m: any) => m.id).sort()).toEqual(['u1', 'u2']);
    expect(host.of('chat:message').some((m) => m.message.text.includes('Bia entrou na sala'))).toBe(true);
  });

  it('quem sai de vez some da lista depois da tolerância de 30 s e é anunciado', () => {
    const host = connect('SALA1', 'u1');
    const guest = connect('SALA1', 'u2', 'Bia');
    host.clear();
    rm.handleLeave(asWs(guest));
    // durante a tolerância ainda é considerado membro (recarregar a página não derruba ninguém)
    expect(rm.isMember('SALA1', 'u2')).toBe(true);
    vi.advanceTimersByTime(30_000);
    expect(rm.isMember('SALA1', 'u2')).toBe(false);
    expect(host.of('chat:message').some((m) => m.message.text.includes('Bia saiu da sala'))).toBe(true);
    expect(host.last('members:update').members.map((m: any) => m.id)).toEqual(['u1']);
  });

  it('sair pelo comando room:leave libera a função de Host imediatamente', () => {
    const host = connect('SALA1', 'u1');
    connect('SALA1', 'u2');
    send(host, { type: 'room:leave' });
    expect(rm.isMember('SALA1', 'u1')).toBe(false);
    expect(stateOf('SALA1').hostId).toBe('u2');
  });

  it('voltar dentro dos 30 s é reconexão silenciosa (sem "saiu"/"entrou")', () => {
    const host = connect('SALA1', 'u1');
    const guest = connect('SALA1', 'u2', 'Bia');
    rm.handleLeave(asWs(guest));
    host.clear();
    vi.advanceTimersByTime(10_000);
    connect('SALA1', 'u2', 'Bia');
    vi.advanceTimersByTime(30_000);
    expect(host.of('chat:message').filter((m) => /saiu|entrou/.test(m.message.text))).toHaveLength(0);
    expect(rm.isMember('SALA1', 'u2')).toBe(true);
  });

  it('segunda aba com o mesmo usuário recebe outro ID e nunca rouba o Host', () => {
    connect('SALA1', 'u1');
    const second = connect('SALA1', 'u1');
    const assigned = second.last('room:state').assignedUserId;
    expect(assigned).toMatch(/^u1_tab\d{4}$/);
    expect(stateOf('SALA1').hostId).toBe('u1');
  });

  it('dados de entrada inválidos são recusados', () => {
    const s = new FakeSocket();
    rm.handleClientMessage(asWs(s), JSON.stringify({ type: 'room:join', roomId: 'a b/../c', user: { id: 'x', username: 'y' } }));
    expect(s.last('error')).toMatchObject({ code: 'bad_request' });
    expect(rm.getRoomInfo('a b/../c').exists).toBe(false);
  });

  it('mensagem sem entrar numa sala é recusada', () => {
    const s = new FakeSocket();
    send(s, { type: 'playback:play', position: 5 });
    expect(s.last('error')).toBeTruthy();
  });
});

describe('Host autoritativo', () => {
  it('só o Host controla play/pause/seek/velocidade; o espectador é ignorado', () => {
    const host = connect('SALA1', 'u1');
    const guest = connect('SALA1', 'u2');
    host.clear();
    guest.clear();

    send(guest, { type: 'playback:play', position: 30 });
    send(guest, { type: 'playback:seek', position: 99 });
    send(guest, { type: 'playback:rate', rate: 2 });
    send(guest, { type: 'playback:pause', position: 10 });
    expect(host.of('playback:sync')).toHaveLength(0);
    expect(stateOf('SALA1').playback).toMatchObject({ playing: false, position: 0, rate: 1 });

    send(host, { type: 'playback:play', position: 12 });
    expect(guest.last('playback:sync')).toMatchObject({ action: 'play', triggeredBy: 'u1' });
    expect(stateOf('SALA1').playback).toMatchObject({ playing: true });

    send(host, { type: 'playback:seek', position: 40 });
    expect(guest.last('playback:sync')).toMatchObject({ action: 'seek' });
    expect(guest.last('playback:sync').playback.position).toBeCloseTo(40, 0);

    send(host, { type: 'playback:rate', rate: 1.5 });
    expect(stateOf('SALA1').playback.rate).toBe(1.5);
    send(host, { type: 'playback:rate', rate: 99 });
    expect(stateOf('SALA1').playback.rate).toBe(3); // limitado

    send(host, { type: 'playback:pause', position: 41 });
    expect(stateOf('SALA1').playback).toMatchObject({ playing: false, position: 41 });
  });

  it('a posição avança sozinha enquanto toca', () => {
    const host = connect('SALA1', 'u1');
    send(host, { type: 'playback:play', position: 10 });
    vi.advanceTimersByTime(5000);
    expect(stateOf('SALA1').playback.position).toBeCloseTo(15, 0);
  });

  it('entrega posição, pausa e velocidade à pessoa que entra no meio do vídeo', () => {
    const host = connect('SALA1', 'u1');
    send(host, { type: 'media:set', media: { url: 'https://cdn.test/ep.mkv', title: 'Episódio' } });
    send(host, { type: 'playback:play', position: 60 });
    send(host, { type: 'playback:rate', rate: 1.5 });
    vi.advanceTimersByTime(4000);

    const guest = connect('SALA1', 'u2');
    expect(guest.last('room:state').state.playback).toMatchObject({ playing: true, position: 66, rate: 1.5 });

    send(host, { type: 'playback:pause', position: 67 });
    vi.advanceTimersByTime(4000);
    const lateGuest = connect('SALA1', 'u3');
    expect(lateGuest.last('room:state').state.playback).toMatchObject({ playing: false, position: 67, rate: 1.5 });
  });

  it('heartbeat é só telemetria: não mexe na timeline da sala', () => {
    const host = connect('SALA1', 'u1');
    const guest = connect('SALA1', 'u2');
    send(host, { type: 'playback:play', position: 10 });
    const before = stateOf('SALA1').playback.position;
    send(guest, { type: 'client:heartbeat', clientTime: Date.now() - 30, currentTime: 9999, state: 'playing' });
    send(host, { type: 'client:heartbeat', clientTime: Date.now() - 30, currentTime: 0, state: 'playing' });
    expect(stateOf('SALA1').playback.position).toBeCloseTo(before, 1);
    expect(guest.last('server:heartbeat_ack')).toBeTruthy();
    const member = stateOf('SALA1').members.find((m) => m.id === 'u2')!;
    expect(member.currentTime).toBe(9999);
  });

  it('só o Host troca a mídia; a sala guarda as faixas disponíveis mas não a escolhida', () => {
    const host = connect('SALA1', 'u1');
    const guest = connect('SALA1', 'u2');
    const media = { url: '/api/uploads/x/a.mkv', title: 'Filme', duration: 0, audioTracks: [{ id: '1', label: 'JP' }, { id: '2', label: 'PT' }] };

    send(guest, { type: 'media:set', media });
    expect(stateOf('SALA1').media).toBeNull();

    send(host, { type: 'media:set', media });
    expect(guest.last('media:sync').media).toMatchObject({ title: 'Filme', generation: 1 });
    expect(guest.last('media:sync').media.audioTracks).toHaveLength(2);

    // seleção de faixa é local: o servidor ignora e nada vai para os outros
    guest.clear();
    send(host, { type: 'track:audio', trackId: '2' });
    send(host, { type: 'track:subtitle', trackId: 'x' });
    expect(guest.sent).toHaveLength(0);
    expect(stateOf('SALA1')).not.toHaveProperty('audioTrack');
    expect(stateOf('SALA1')).not.toHaveProperty('subtitleTrack');
  });

  it('trocar a mídia zera a posição e incrementa a geração', () => {
    const host = connect('SALA1', 'u1');
    const m = { url: 'http://a/b.mkv', title: 'A', duration: 0 };
    send(host, { type: 'media:set', media: m });
    send(host, { type: 'playback:seek', position: 50 });
    send(host, { type: 'media:set', media: { ...m, title: 'B' } });
    expect(stateOf('SALA1').media).toMatchObject({ title: 'B', generation: 2 });
    expect(stateOf('SALA1').playback).toMatchObject({ playing: false, position: 0 });
  });

  it('só o Host remove a geração atual e o próximo vídeo recebe uma geração nova', () => {
    const host = connect('SALA1', 'u1');
    const guest = connect('SALA1', 'u2');
    const media = { url: 'https://cdn.test/ep.mkv', title: 'Episódio', duration: 100 };
    send(host, { type: 'media:set', media, initialPosition: 25 });
    send(guest, { type: 'media:clear', generation: 1 });
    send(host, { type: 'media:clear', generation: 0 });
    expect(stateOf('SALA1').media?.generation).toBe(1);

    send(host, { type: 'media:clear', generation: 1 });
    expect(guest.last('room:state').state).toMatchObject({
      media: null,
      playback: { playing: false, position: 0, rate: 1 },
    });
    expect(stateOf('SALA1').members).toHaveLength(2);

    send(host, { type: 'media:set', media });
    send(host, { type: 'media:clear', generation: 1 });
    expect(stateOf('SALA1').media?.generation).toBe(2);
  });
});

describe('passar o Host', () => {
  it('transfere o controle durante a reprodução e só aceita comandos do novo Host', () => {
    const host = connect('SALA1', 'u1');
    const guest = connect('SALA1', 'u2');
    send(host, { type: 'playback:play', position: 10 });
    vi.advanceTimersByTime(5000);
    send(host, { type: 'room:transfer_host', newHostId: 'u2' });
    expect(stateOf('SALA1').hostId).toBe('u2');
    expect(stateOf('SALA1').playback).toMatchObject({ playing: true, position: 15 });
    expect(rm.isHostMember('SALA1', 'u2')).toBe(true);
    expect(rm.isHostMember('SALA1', 'u1')).toBe(false);

    guest.clear();
    send(host, { type: 'playback:pause', position: 4 });
    send(guest, { type: 'playback:seek', position: 25 });
    send(host, { type: 'playback:seek', position: 5 });
    expect(guest.of('playback:sync')).toHaveLength(1);
    expect(guest.last('playback:sync')).toMatchObject({ action: 'seek', triggeredBy: 'u2' });
    expect(stateOf('SALA1').playback).toMatchObject({ playing: true, position: 25 });
  });

  it('espectador não consegue passar o Host', () => {
    connect('SALA1', 'u1');
    const guest = connect('SALA1', 'u2');
    send(guest, { type: 'room:transfer_host', newHostId: 'u2' });
    expect(stateOf('SALA1').hostId).toBe('u1');
  });

  it('mantém o Host durante uma queda curta, mesmo quando chega outro participante', () => {
    const host = connect('SALA1', 'u1');
    connect('SALA1', 'u2');
    rm.handleLeave(asWs(host));
    vi.advanceTimersByTime(10_000);

    const guest = connect('SALA1', 'u3');
    expect(guest.last('room:state').state.hostId).toBe('u1');

    const returned = connect('SALA1', 'u1');
    expect(returned.last('room:state')).toMatchObject({
      assignedUserId: 'u1',
      state: { hostId: 'u1' },
    });
    vi.advanceTimersByTime(30_000);
    expect(stateOf('SALA1').hostId).toBe('u1');
  });

  it('se o Host sai de vez, o próximo vira Host', () => {
    const host = connect('SALA1', 'u1');
    connect('SALA1', 'u2');
    rm.handleLeave(asWs(host));
    vi.advanceTimersByTime(30_000);
    expect(stateOf('SALA1').hostId).toBe('u2');
  });
});

describe('moderação', () => {
  it('kick: o alvo recebe o aviso, a conexão fecha com 4001 e ele não é banido', () => {
    const host = connect('SALA1', 'u1');
    const guest = connect('SALA1', 'u2', 'Bia');
    host.clear();
    send(host, { type: 'room:kick', targetUserId: 'u2' });
    expect(guest.last('error')).toMatchObject({ code: 'kicked' });
    expect(guest.closeCode).toBe(4001);
    expect(host.of('chat:message').some((m) => m.message.text.includes('Bia foi expulso'))).toBe(true);
    vi.advanceTimersByTime(4000);
    expect(rm.isMember('SALA1', 'u2')).toBe(false);
    // pode voltar
    const again = connect('SALA1', 'u2', 'Bia');
    expect(again.last('room:state')).toBeTruthy();
  });

  it('espectador não expulsa ninguém e o Host não expulsa a si mesmo', () => {
    const host = connect('SALA1', 'u1');
    const guest = connect('SALA1', 'u2');
    send(guest, { type: 'room:kick', targetUserId: 'u1' });
    expect(host.closeCode).toBeNull();
    send(host, { type: 'room:kick', targetUserId: 'u1' });
    expect(host.closeCode).toBeNull();
  });

  it('ban: fecha com 4002, invalida o token na hora e impede de voltar; unban libera', () => {
    const host = connect('SALA1', 'u1');
    const guest = connect('SALA1', 'u2', 'Bia');
    send(host, { type: 'room:ban', targetUserId: 'u2' });
    expect(guest.last('error')).toMatchObject({ code: 'banned' });
    expect(guest.closeCode).toBe(4002);
    expect(rm.isMember('SALA1', 'u2')).toBe(false); // token não vale mais, sem esperar a tolerância
    expect(host.last('room:bans_update').bannedMembers.map((b: any) => b.userId)).toEqual(['u2']);

    const retry = connect('SALA1', 'u2', 'Bia');
    expect(retry.last('error')).toMatchObject({ code: 'banned' });
    expect(retry.closeCode).toBe(4002);

    send(host, { type: 'room:unban', targetUserId: 'u2' });
    expect(host.last('room:bans_update').bannedMembers).toEqual([]);
    const back = connect('SALA1', 'u2', 'Bia');
    expect(back.last('room:state')).toBeTruthy();
    expect(back.closeCode).toBeNull();
  });

  it('o ban vale para a pessoa, não para a aba: abas extras (_tab) caem juntas e não voltam', () => {
    const host = connect('SALA1', 'u1');
    const first = connect('SALA1', 'u2', 'Bia');
    const second = connect('SALA1', 'u2', 'Bia'); // outra aba da mesma pessoa
    const tabId = second.last('room:state').assignedUserId as string;
    expect(tabId).toMatch(/^u2_tab\d{4}$/);

    // o Host bane pelo ID que vê na lista (o da segunda aba)
    send(host, { type: 'room:ban', targetUserId: tabId });
    expect(first.closeCode).toBe(4002);
    expect(second.closeCode).toBe(4002);
    expect(host.last('room:bans_update').bannedMembers.map((b: any) => b.userId)).toEqual(['u2']);

    // nem pelo ID-base nem por uma terceira aba
    expect(connect('SALA1', 'u2').last('error')).toMatchObject({ code: 'banned' });
    expect(rm.isMember('SALA1', tabId)).toBe(false);

    send(host, { type: 'room:unban', targetUserId: 'u2' });
    expect(connect('SALA1', 'u2').last('room:state')).toBeTruthy();
  });

  it('o Host não consegue banir a si mesmo por outra aba', () => {
    const host = connect('SALA1', 'u1');
    const hostTab = connect('SALA1', 'u1');
    const tabId = hostTab.last('room:state').assignedUserId as string;
    send(host, { type: 'room:ban', targetUserId: tabId });
    expect(host.closeCode).toBeNull();
    expect(hostTab.closeCode).toBeNull();
  });

  it('só o Host bane e desbane', () => {
    connect('SALA1', 'u1');
    const g1 = connect('SALA1', 'u2');
    const g2 = connect('SALA1', 'u3');
    send(g1, { type: 'room:ban', targetUserId: 'u3' });
    expect(g2.closeCode).toBeNull();
    expect(stateOf('SALA1').bannedMembers).toEqual([]);
  });
});

describe('sala vazia e nomes', () => {
  it('sala vazia é encerrada 30 s depois da saída da última pessoa e vira "closed"', () => {
    const host = connect('SALA1', 'u1');
    expect(rm.getRoomInfo('SALA1')).toMatchObject({ exists: true, closed: false });
    rm.handleLeave(asWs(host));
    vi.advanceTimersByTime(29_999);
    expect(rm.getRoomInfo('SALA1').exists).toBe(true);
    vi.advanceTimersByTime(1);
    expect(rm.getRoomInfo('SALA1')).toMatchObject({ exists: false, closed: true });
    expect(rm.getClosedAt('SALA1')).toBeTypeOf('number');
    expect(rm.isRoomActive('SALA1')).toBe(false);
  });

  it('entrar de novo antes dos 30 s cancela o encerramento', () => {
    const host = connect('SALA1', 'u1');
    rm.handleLeave(asWs(host));
    vi.advanceTimersByTime(24_000);
    connect('SALA1', 'u1');
    vi.advanceTimersByTime(60_000);
    expect(rm.getRoomInfo('SALA1')).toMatchObject({ exists: true, closed: false });
  });

  it('trocar de nome é anunciado no chat e atualizado na lista', () => {
    const host = connect('SALA1', 'u1', 'Espectador #1234');
    const guest = connect('SALA1', 'u2', 'Bia');
    host.clear();
    send(guest, { type: 'user:update', username: '  Beatriz  ' });
    expect(host.of('chat:message').some((m) => m.message.text === 'Bia agora se chama Beatriz.')).toBe(true);
    expect(host.last('members:update').members.find((m: any) => m.id === 'u2').username).toBe('Beatriz');
  });

  it('chat: mensagens vazias são ignoradas e o histórico fica limitado', () => {
    const host = connect('SALA1', 'u1');
    host.clear();
    send(host, { type: 'chat:send', text: '   ' });
    expect(host.of('chat:message')).toHaveLength(0);
    for (let i = 0; i < 130; i++) send(host, { type: 'chat:send', text: `m${i}` });
    const late = connect('SALA1', 'u2');
    // quem entra depois recebe só as últimas 20 do histórico
    expect(late.of('chat:message').filter((m) => m.message.userId === 'u1')).toHaveLength(20);
  });
});

describe('links opacos', () => {
  const HOST_LINK = 'https://api.exemplo.test/dl?token=CHAVE-DO-HOST&f=1';
  const ANA_LINK = 'https://cdn.exemplo.test/CHAVE-DA-ANA/ep2.mkv';
  const everything = (s: FakeSocket) => JSON.stringify(s.sent);
  const linkIdOf = linkIdFor;

  it('o espectador não recebe o link do Host em lugar nenhum, o Host sim, e o id é o mesmo para quem assiste', () => {
    const host = connect('LK1', 'h', 'Host');
    const a = connect('LK1', 'a', 'Ana');
    const b = connect('LK1', 'b', 'Bia');
    send(host, { type: 'media:set', media: { url: HOST_LINK, title: 'Ep 1', duration: 0, subtitles: [{ id: 's', url: `/api/subtitle?url=${encodeURIComponent(HOST_LINK)}&track=2` }] } });

    expect(everything(host)).toContain('CHAVE-DO-HOST');
    for (const s of [a, b]) {
      expect(everything(s)).not.toContain('CHAVE-DO-HOST');
      expect(everything(s)).not.toContain(encodeURIComponent(HOST_LINK));
    }
    const idA = a.last('media:sync').media.url;
    expect(idA).toMatch(/^lk_[\w-]{22}$/);
    expect(b.last('media:sync').media.url).toBe(idA);
    expect(a.last('media:sync').media.subtitles[0].url).toBe(`/api/subtitle?url=${idA}&track=2`);

    // Quem entra depois também recebe só o id
    const late = connect('LK1', 'l', 'Lia');
    expect(JSON.stringify(late.sent)).not.toContain('CHAVE-DO-HOST');
    expect(late.last('room:state').state.media.url).toBe(idA);
    expect(rm.resolveLink('LK1', idA)).toBe(HOST_LINK);
  });

  it('cada link da fila só aparece inteiro para quem o adicionou', () => {
    const host = connect('LK2', 'h', 'Host');
    const ana = connect('LK2', 'a', 'Ana');
    send(ana, { type: 'request:add', url: ANA_LINK, title: 'Ep 2' });
    send(host, { type: 'request:approve', itemId: stateOf('LK2').requests![0].id });
    send(host, { type: 'playlist:add', url: HOST_LINK, title: 'Ep 1' });
    expect(everything(ana)).toContain('CHAVE-DA-ANA');
    expect(everything(ana)).not.toContain('CHAVE-DO-HOST');
    expect(everything(host)).toContain('CHAVE-DO-HOST');
    expect(everything(host)).not.toContain('CHAVE-DA-ANA'); // nem o Host vê o link de outra pessoa
    expect(host.last('playlist:update').playlist[0].url).toMatch(/^lk_/);
  });

  it('o Host toca o item de outra pessoa pelo id e o dono do vídeo continua sendo quem o adicionou', () => {
    const host = connect('LK3', 'h', 'Host');
    const ana = connect('LK3', 'a', 'Ana');
    const bia = connect('LK3', 'b', 'Bia');
    send(ana, { type: 'request:add', url: ANA_LINK, title: 'Ep 2' });
    send(host, { type: 'request:approve', itemId: stateOf('LK3').requests![0].id });
    const item = host.last('playlist:update').playlist[0];
    send(host, { type: 'playlist:take', itemId: item.id });
    send(host, { type: 'media:set', media: { url: item.url, title: 'Ep 2', duration: 0 } });

    expect(stateOf('LK3').media).toMatchObject({ url: ANA_LINK, ownerId: 'a' });
    expect(ana.last('media:sync').media.url).toBe(ANA_LINK);
    expect(host.last('media:sync').media.url).toBe(item.url);
    expect(everything(bia)).not.toContain('CHAVE-DA-ANA');
  });

  it('id desconhecido em media:set é ignorado e o link de outra sala não vale', () => {
    const host = connect('LK4', 'h', 'Host');
    send(host, { type: 'media:set', media: { url: 'lk_' + 'z'.repeat(22), title: 'X', duration: 0 } });
    expect(stateOf('LK4').media).toBeNull();

    const other = connect('LK5', 'o', 'Outro');
    send(other, { type: 'media:set', media: { url: HOST_LINK, title: 'Y', duration: 0 } });
    const id = stateOf('LK5').media!.url;
    expect(rm.resolveLink('LK4', linkIdOf('LK5', HOST_LINK))).toBeNull();
    expect(id).toBe(HOST_LINK); // o estado interno guarda o link; só o que sai é trocado
  });

  it('arquivo enviado ao próprio site e YouTube não são trocados', () => {
    const host = connect('LK6', 'h', 'Host');
    const guest = connect('LK6', 'g', 'Gui');
    const upload = 'http://127.0.0.1:3000/api/uploads/0123456789abcdef/video.mkv?t=abc';
    send(host, { type: 'media:set', media: { url: upload, title: 'Envio', duration: 0 } });
    expect(guest.last('media:sync').media.url).toBe(upload);
    send(host, { type: 'media:set', media: { url: 'https://www.youtube.com/watch?v=abcdefghijk', title: 'YT', duration: 0 } });
    expect(guest.last('media:sync').media.url).toBe('https://www.youtube.com/watch?v=abcdefghijk');
  });

  it('capítulos aceitam o link e o id da mídia atual; fingerprint só passa sem o link dentro', () => {
    const host = connect('LK7', 'h', 'Host');
    send(host, { type: 'media:set', media: { url: HOST_LINK, title: 'Ep', duration: 0, fingerprint: 'url:https://api.exemplo.test/dl?f=1' } });
    expect(stateOf('LK7').media!.fingerprint).toBeUndefined();
    send(host, { type: 'media:set', media: { url: HOST_LINK, title: 'Ep', duration: 0, fingerprint: 'ih:abc123|f:1|n:ep.mkv|s:' } });
    expect(stateOf('LK7').media!.fingerprint).toBe('ih:abc123|f:1|n:ep.mkv|s:');

    const id = linkIdOf('LK7', HOST_LINK);
    send(host, { type: 'media:chapters', url: id, chapters: [{ startTime: 0, endTime: 90, title: 'OP' }] });
    expect(stateOf('LK7').media!.chapters).toHaveLength(1);
    send(host, { type: 'media:chapters', url: HOST_LINK, chapters: [{ startTime: 0, endTime: 30, title: 'A' }, { startTime: 30, title: 'B' }] });
    expect(stateOf('LK7').media!.chapters).toHaveLength(2);
  });
});
