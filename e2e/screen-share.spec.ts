import { test, expect, type BrowserContext, type BrowserContextOptions, type Page, type WebSocket as PlaywrightSocket } from '@playwright/test';
import { confirmRoomAction, createEmptyRoom, createRoom, joinRoom, newUser, openParticipants, revealRoomDock, state, submitName, togglePlay, trackRoomSocket, video, waitReady } from './helpers';
import type { RoomScreen } from '../src/types/screen';
import type { ServerMessage } from '../src/types/sync';

/**
 * Transmissão de tela, de ponta a ponta com o motor FALSO: servidor, WebSocket, token, chaves, interface e ciclo de
 * vida são os de verdade; só a captura/codec/relay são trocados (o Chromium do CI não codifica H.264 e não há relay).
 * O motor real é coberto pelo Vitest e por roteiros manuais contra o relay da Cloudflare.
 */

interface FakeLog {
  pub: Array<{ type: string; quality?: string; epoch?: number; hasUrl?: boolean }>;
  view: string[];
  keys: number[];
  volume: number;
}

/** Roda na página antes de o app carregar. */
function installFakeEngine() {
  const w = window as unknown as { __screenLog: FakeLog; __cancelPicker?: boolean };
  w.__screenLog = { pub: [], view: [], keys: [], volume: 0 };
  const log = w.__screenLog;
  const keyFor = (epoch: number) => btoa(String.fromCharCode(...new Uint8Array(32).fill(epoch)));
  (globalThis as unknown as { __LUNIO_SCREEN_ENGINE__: unknown }).__LUNIO_SCREEN_ENGINE__ = {
    async createPublisher() {
      let epoch = 1;
      let bytes = 0;
      // prévia falsa: um canvas animado vira um MediaStream de verdade
      const pc = document.createElement('canvas');
      pc.width = 160;
      pc.height = 90;
      const pg = pc.getContext('2d')!;
      let n = 0;
      setInterval(() => {
        pg.fillStyle = `hsl(${(n += 7) % 360} 60% 40%)`;
        pg.fillRect(0, 0, 160, 90);
      }, 100);
      const previewStream = pc.captureStream(10);
      return {
        previewStream,
        get stats() {
          bytes += 125_000; // ~1 Mbps por segundo de leitura
          return { hasSubscribers: true, fps: 30, width: 1920, height: 1080, bytesOut: bytes };
        },
        async replaceSource() {
          log.pub.push({ type: 'switch' });
          return 'switched';
        },
        async setQuality(q: { id: string }) {
          log.pub.push({ type: 'quality', quality: q.id });
        },
        async start(opts: { quality: { id: string }; initialKey: { epoch: number }; url: string }) {
          log.pub.push({ type: 'start', quality: opts.quality.id, epoch: opts.initialKey.epoch, hasUrl: Boolean(opts.url) });
          if (w.__cancelPicker) throw Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
        },
        async rotateKey() {
          epoch += 1;
          log.pub.push({ type: 'rotate', epoch });
          return { epoch, key: keyFor(epoch) };
        },
        async stop() {
          log.pub.push({ type: 'stop' });
        },
        async flush() {},
      };
    },
    async createViewer(events: { onStatus(s: string, d?: string): void }) {
      let canvas: HTMLCanvasElement | null = null;
      const draw = () => {
        if (!canvas) return;
        canvas.width = 320;
        canvas.height = 180;
        const g = canvas.getContext('2d')!;
        g.fillStyle = '#2a6';
        g.fillRect(0, 0, 320, 180);
      };
      return {
        attach(c: HTMLCanvasElement) {
          canvas = c;
        },
        async addKey(k: { epoch: number }) {
          log.keys.push(k.epoch);
        },
        async watch() {
          log.view.push('watch');
          events.onStatus('waiting');
          draw();
          events.onStatus('watching');
        },
        pause() {
          log.view.push('pause');
          events.onStatus('paused');
        },
        resume() {
          log.view.push('resume');
          draw();
          events.onStatus('watching');
        },
        setVolume(value: number) { log.volume = value; },
        async setSinkId() {},
        stop() {
          log.view.push('stop');
        },
        stats: {},
      };
    },
  };
}

// Usa o estado enviado a esta sala. O contador global de /api/status inclui salas de outros testes.
function observeRoom(page: Page) {
  let socket: PlaywrightSocket | undefined;
  let joined: { roomId: string; hostId: string; assignedUserId?: string; screen: RoomScreen | null } | undefined;
  let screen: RoomScreen | null | undefined;
  page.on('websocket', (ws) => {
    if (new URL(ws.url()).pathname !== '/api/ws') return;
    socket = ws;
    joined = undefined;
    screen = undefined;
    ws.on('framereceived', ({ payload }) => {
      if (socket !== ws) return;
      const message = JSON.parse(String(payload)) as ServerMessage;
      if (message.type === 'room:state') {
        const { roomId, hostId, screen: initialScreen } = message.state;
        screen = initialScreen ?? null;
        joined = { roomId, hostId, screen, assignedUserId: message.assignedUserId };
      } else if (message.type === 'screen:state') {
        screen = message.screen;
      }
    });
  });
  return {
    get socket() { return socket; },
    get joined() { return joined; },
    get screen() { return screen; },
  };
}

const opened: BrowserContext[] = [];

async function user(browser: import('@playwright/test').Browser, options?: BrowserContextOptions) {
  const u = await newUser(browser, options);
  opened.push(u.context);
  await u.page.addInitScript(installFakeEngine);
  return { ...u, room: observeRoom(u.page) };
}

// Teste que falha no meio não pode deixar a sala ao vivo para o teste seguinte
test.afterEach(async () => {
  for (const c of opened.splice(0)) await c.close().catch(() => {});
});

const shareBtn = (p: Page) => p.locator('#btn-screen-share');
const stopBtn = (p: Page) => p.getByRole('button', { name: 'Parar de compartilhar' });
const backdrop = (p: Page) => p.locator('video.pointer-events-none');
const canvas = (p: Page) => p.locator('#room-live-canvas');
const strip = (p: Page) => p.locator('#room-member-strip');
const log = (p: Page) => p.evaluate(() => (window as unknown as { __screenLog: FakeLog }).__screenLog);
async function reveal(p: Page) {
  await p.mouse.move(410, 330);
  await p.mouse.move(420, 340);
}

async function startSharing(host: Page, quality = /720p 60 fps/) {
  await revealRoomDock(host);
  await shareBtn(host).click();
  await host.getByRole('menuitemradio', { name: quality }).click();
  await host.getByRole('button', { name: 'Transmitir', exact: true }).click();
  await expect(stopBtn(host)).toBeVisible();
}

async function stopSharing(host: Page) {
  await reveal(host);
  await stopBtn(host).click();
}

async function watch(p: Page) {
  await reveal(p);
  await strip(p).getByRole('button', { name: 'Assistir transmissão' }).click();
  await expectWatching(p);
}

async function expectWatching(p: Page) {
  await expect(canvas(p)).toBeVisible();
  // o palco aparece ao conectar; o espectador (falso) só conclui depois do token
  await expect.poll(async () => (await log(p)).view).toContain('watch');
}

const closeAll = async (...ctxs: BrowserContext[]) => {
  for (const c of ctxs) await c.close().catch(() => {});
};

test.describe('transmissão de tela (motor falso)', () => {
  test('o botão do Host fica na barra enquanto a disponibilidade da transmissão é verificada', async ({ browser }) => {
    const host = await user(browser);
    let allowStatus = false;
    let failedStatusRequests = 0;
    await host.page.route('**/api/status', (route) => {
      if (allowStatus) return route.fallback();
      failedStatusRequests++;
      return route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } });
    });

    await createRoom(host.page, 'Ana');
    await waitReady(host.page);
    await revealRoomDock(host.page);
    const button = shareBtn(host.page);
    await expect(button).toBeVisible();
    await expect(button).toBeDisabled();
    await expect(button).toHaveAccessibleDescription('Verificando a disponibilidade da transmissão…');
    await expect.poll(() => failedStatusRequests).toBeGreaterThan(0);

    allowStatus = true;
    await expect(button).toBeEnabled({ timeout: 25_000 });
    await button.click();
    await expect(host.page.getByRole('dialog', { name: 'Transmitir a tela' })).toBeVisible();
  });

  test('roteiro: só o Host vê o botão, transmitir, assistir, voltar ao vídeo e parar', async ({ browser }) => {
    const host = await user(browser);
    const guest = await user(browser);
    const code = await createRoom(host.page, 'Ana');
    await joinRoom(guest.page, code, 'Bia');
    await waitReady(host.page);
    await waitReady(guest.page);
    await togglePlay(host.page);
    await expect.poll(async () => (await state(guest.page)).paused).toBe(false);

    await reveal(host.page);
    await expect(shareBtn(host.page)).toBeVisible();
    await reveal(guest.page);
    await expect(shareBtn(guest.page)).toHaveCount(0);

    await expect.poll(() => host.room.screen).toBeNull();
    await startSharing(host.page, /720p 60 fps/);
    const pubLog = await log(host.page);
    expect(pubLog.pub[0]).toEqual({ type: 'start', quality: '720p60', epoch: 1, hasUrl: true });
    await expect.poll(() => host.room.screen).toMatchObject({ live: true });

    const hostMini = strip(host.page).getByRole('button', { name: 'Focar vídeo da sala' });
    await expect(hostMini).toBeVisible();
    await expect(strip(host.page).getByRole('button').last()).toHaveAccessibleName('Focar vídeo da sala');
    await expect(video(host.page)).toBeHidden();
    await expect(host.page.locator('#player-bottom-controls-bar')).toBeHidden();

    // o espectador continua no vídeo até escolher assistir à transmissão
    await expect(video(guest.page)).toBeVisible();
    await expect(strip(guest.page).getByRole('button', { name: 'Assistir transmissão' })).toBeVisible();
    await expect(guest.page.getByText('O Host está transmitindo a tela', { exact: true })).toHaveCount(0);
    await watch(guest.page);
    expect((await log(guest.page)).keys).toEqual([1]);
    await expect(video(guest.page)).toBeHidden();
    const videoTile = strip(guest.page).getByRole('button', { name: 'Focar vídeo da sala' });
    await expect(videoTile).toBeVisible();
    await expect.poll(() => videoTile.locator('canvas').evaluate((mini: HTMLCanvasElement) =>
      mini.getContext('2d')?.getImageData(mini.width / 2, mini.height / 2, 1, 1).data[3]
    )).toBe(255);
    const videoBox = (await videoTile.boundingBox())!;
    const liveBox = (await canvas(guest.page).boundingBox())!;
    const playerBox = (await guest.page.locator('#video-player-root').boundingBox())!;
    expect(liveBox.width).toBeCloseTo(playerBox.width, 0);
    expect(liveBox.y + liveBox.height).toBeLessThanOrEqual(videoBox.y);
    await expect(guest.page.locator('#player-bottom-controls-bar')).toBeHidden();

    // O vídeo segue tocando em segundo plano, inclusive ao usar uma tecla que só controla o vídeo.
    const position = (await state(guest.page)).t;
    await host.page.keyboard.press('k');
    await expect.poll(async () => (await state(guest.page)).t).toBeGreaterThan(position + 1);

    // o Host vê os números e quem está assistindo; quem assiste tem volume e "Voltar ao vídeo" na mesma barra
    await expect(host.page.getByLabel(/Assistindo \(1\): Bia/)).toBeVisible();
    await expect(host.page.getByText(/\d+ fps · [\d.,]+ Mbps/)).toBeVisible();
    // o volume é vertical e abre ao passar o mouse no botão de som, com a porcentagem
    await reveal(guest.page);
    await guest.page.getByRole('button', { name: 'Silenciar a transmissão' }).hover();
    await expect(guest.page.getByLabel('Volume da transmissão')).toBeVisible();
    await expect(guest.page.getByText('100%')).toBeVisible();
    await guest.page.getByRole('button', { name: 'Silenciar a transmissão' }).click();
    await guest.page.getByRole('button', { name: 'Ativar o som da transmissão' }).click();
    await expect(guest.page.getByRole('button', { name: 'Silenciar a transmissão' })).toBeVisible();

    // prévia e "Trocar a tela" (sem parar a transmissão)
    // a prévia é a imagem do player por trás (e dá para esconder)
    await expect(backdrop(host.page)).toBeVisible();
    await host.page.getByRole('button', { name: 'Esconder a prévia' }).click();
    await expect(backdrop(host.page)).toHaveCount(0);
    await expect(hostMini).toBeVisible();
    await expect(host.page.getByText('Prévia oculta', { exact: true })).toBeVisible();
    await expect(canvas(guest.page)).toBeVisible();
    await host.page.getByRole('button', { name: 'Ver a prévia' }).click();
    await expect(backdrop(host.page)).toBeVisible();

    // qualidade ao vivo: o Host escolhe 720p30 na barra e a sala inteira passa a ver a qualidade nova
    await reveal(host.page);
    await host.page.getByRole('button', { name: 'Qualidade da transmissão' }).click();
    await host.page.getByRole('menuitemradio', { name: /720p 30 fps/ }).click();
    await expect.poll(async () => (await log(host.page)).pub.filter((e) => e.type === 'quality').map((e) => e.quality)).toEqual(['720p30']);
    await reveal(guest.page);
    await expect(guest.page.getByText('720p30', { exact: true })).toBeVisible();
    await reveal(host.page);
    await host.page.getByRole('button', { name: 'Trocar a tela' }).click();
    await expect.poll(async () => (await log(host.page)).pub.map((e) => e.type)).toContain('switch');
    await expect(stopBtn(host.page)).toBeVisible();
    expect(await video(guest.page).evaluate((v: HTMLVideoElement) => v.muted)).toBe(true);
    await expect(guest.page.getByText(/Vídeo pausado por/)).toHaveCount(0);

    // Foco muda a imagem principal e o som sem desconectar a live.
    await reveal(guest.page);
    await videoTile.click();
    await expect(canvas(guest.page)).toBeHidden();
    const liveTile = strip(guest.page).getByRole('button', { name: 'Focar transmissão' });
    await expect(liveTile).toBeVisible();
    await expect.poll(() => liveTile.locator('canvas').evaluate((mini: HTMLCanvasElement) =>
      mini.getContext('2d')?.getImageData(mini.width / 2, mini.height / 2, 1, 1).data[3]
    )).toBe(255);
    await expect(video(guest.page)).toBeVisible();
    await expect(guest.page.locator('#player-bottom-controls-bar')).toBeVisible();
    await expect(host.page.getByLabel(/Assistindo \(1\): Bia/)).toBeVisible();
    await expect.poll(() => video(guest.page).evaluate((v: HTMLVideoElement) => v.muted)).toBe(false);
    await expect.poll(async () => (await log(guest.page)).volume).toBe(0);
    await liveTile.press('Space');
    await expect(canvas(guest.page)).toBeVisible();
    await expect.poll(async () => (await log(guest.page)).volume).toBe(1);
    await expect.poll(() => video(guest.page).evaluate((v: HTMLVideoElement) => v.muted)).toBe(true);
    const viewLog = (await log(guest.page)).view;
    expect(viewLog.filter((e) => e === 'watch')).toHaveLength(1);
    expect(viewLog).not.toContain('pause');
    await guest.page.getByRole('button', { name: 'Recolher barra lateral' }).click();
    await guest.page.setViewportSize({ width: 500, height: 800 });
    const mobileVideo = (await videoTile.boundingBox())!;
    const mobileLive = (await canvas(guest.page).boundingBox())!;
    expect(mobileLive.y + mobileLive.height).toBeLessThanOrEqual(mobileVideo.y);
    await videoTile.click();
    await expect(liveTile).toBeVisible();

    // parar: o servidor zera e o espectador é avisado
    const notice = expect(guest.page.getByText('A transmissão acabou')).toBeVisible();
    await stopSharing(host.page);
    await expect.poll(() => host.room.screen).toBeNull();
    await notice;
    expect((await log(host.page)).pub.at(-1)!.type).toBe('stop');

    await closeAll(host.context, guest.context);
  });

  test('quem entra numa sala já ao vivo vê a transmissão em foco e pode voltar ao vídeo pela faixa', async ({ browser }) => {
    const host = await user(browser);
    const guest = await user(browser);
    const code = await createRoom(host.page, 'Ana');
    await waitReady(host.page);
    await startSharing(host.page);
    await joinRoom(guest.page, code, 'Bia');
    await expect.poll(async () => (await log(guest.page)).view).toEqual(['watch']);
    await expect(canvas(guest.page)).toBeVisible();
    const videoTile = strip(guest.page).getByRole('button', { name: 'Focar vídeo da sala' });
    await expect(videoTile).toBeVisible();
    await guest.page.getByRole('button', { name: 'Ocultar participantes' }).click();
    await expect(videoTile).toBeVisible();
    await videoTile.click();
    await expect(video(guest.page)).toBeVisible();
    await expect(strip(guest.page).getByRole('button', { name: 'Focar transmissão' })).toBeVisible();
    await expect.poll(async () => (await log(guest.page)).view).toEqual(['watch']);
  });

  test('a miniatura se expande até o palco e respeita a preferência por movimento reduzido', async ({ browser }) => {
    const host = await user(browser);
    const guest = await user(browser);
    const code = await createRoom(host.page, 'Ana');
    await startSharing(host.page);
    await joinRoom(guest.page, code, 'Bia');
    await expectWatching(guest.page);

    const tile = strip(guest.page).getByRole('button', { name: 'Focar vídeo da sala' });
    await expect.poll(() => tile.locator('canvas').evaluate((frame: HTMLCanvasElement) =>
      frame.getContext('2d')?.getImageData(frame.width / 2, frame.height / 2, 1, 1).data[3]
    )).toBe(255);
    const start = await tile.evaluate((button: HTMLButtonElement) => {
      const thumbnail = button.querySelector('canvas')!.getBoundingClientRect();
      button.click();
      const moving = document.querySelector('[data-source-expansion] canvas:last-child')?.getBoundingClientRect();
      return moving && { x: moving.x - thumbnail.x, y: moving.y - thumbnail.y, width: moving.width - thumbnail.width };
    });
    expect(start).toBeTruthy();
    expect(start!.x).toBeCloseTo(0, 0);
    expect(start!.y).toBeCloseTo(0, 0);
    expect(start!.width).toBeCloseTo(0, 0);
    await expect(video(guest.page)).toBeVisible();
    await expect(guest.page.locator('[data-source-expansion] canvas')).toHaveCount(0);

    await guest.page.emulateMedia({ reducedMotion: 'reduce' });
    const live = strip(guest.page).getByRole('button', { name: 'Focar transmissão' });
    const animated = await live.evaluate((button: HTMLButtonElement) => {
      button.click();
      return Boolean(document.querySelector('[data-source-expansion] canvas'));
    });
    expect(animated).toBe(false);
    await expect(canvas(guest.page)).toBeVisible();
    expect((await log(guest.page)).view).toEqual(['watch']);
  });

  test('a chave gira quando alguém é expulso, banido ou sai, e quem fica recebe a nova', async ({ browser }) => {
    const host = await user(browser);
    const stays = await user(browser);
    const code = await createRoom(host.page, 'Ana');
    await joinRoom(stays.page, code, 'Bia');
    await waitReady(host.page);
    await startSharing(host.page);
    await watch(stays.page);
    expect((await log(stays.page)).keys).toEqual([1]);

    // expulsar
    const kicked = await user(browser);
    await joinRoom(kicked.page, code, 'Cris');
    await expectWatching(kicked.page);
    await openParticipants(host.page);
    await host.page.getByRole('button', { name: 'Expulsar da sala' }).last().click();
    await confirmRoomAction(host.page, 'Expulsar');
    await expect(kicked.page).not.toHaveURL(new RegExp(code, 'i'));
    await expect.poll(async () => (await log(host.page)).pub.filter((e) => e.type === 'rotate').length, { timeout: 15_000 }).toBe(1);
    await expect.poll(async () => (await log(stays.page)).keys, { timeout: 15_000 }).toEqual([1, 2]);

    // banir
    const banned = await user(browser);
    await joinRoom(banned.page, code, 'Duda');
    await expectWatching(banned.page);
    await openParticipants(host.page);
    await host.page.getByRole('button', { name: 'Banir da sala' }).last().click();
    await confirmRoomAction(host.page, 'Banir');
    await expect(banned.page).not.toHaveURL(new RegExp(code, 'i'));
    await expect.poll(async () => (await log(stays.page)).keys, { timeout: 15_000 }).toEqual([1, 2, 3]);

    // A saída pelo botão é explícita; a expiração de um socket caído tem teste com relógio falso.
    const leaves = await user(browser);
    await joinRoom(leaves.page, code, 'Edu');
    await expectWatching(leaves.page);
    const viewport = leaves.page.viewportSize()!;
    await leaves.page.mouse.move(viewport.width / 2, viewport.height - 4);
    await leaves.page.getByRole('button', { name: 'Sair', exact: true }).click();
    await confirmRoomAction(leaves.page, 'Sair');
    await expect(leaves.page).not.toHaveURL(new RegExp(code, 'i'));
    await expect.poll(async () => (await log(stays.page)).keys, { timeout: 20_000 }).toEqual([1, 2, 3, 4]);
    await stopSharing(host.page);
    await expect.poll(() => host.room.screen).toBeNull();

    expect((await log(host.page)).pub.filter((e) => e.type === 'rotate').map((e) => e.epoch)).toEqual([2, 3, 4]);
    await closeAll(host.context, stays.context, kicked.context, banned.context, leaves.context);
  });

  test('sala vazia pela nova Home permite o Host compartilhar tela pelo palco/dock', async ({ browser }) => {
    const host = await user(browser);
    const guest = await user(browser);
    const code = await createEmptyRoom(host.page, { username: 'Ana', roomName: 'Sala de Tela' });
    await expect(host.page.locator('#room-member-grid')).toBeVisible();

    // sem vídeo, o Host vê o CTA "Compartilhar tela" na barra do palco vazio e o botão na dock
    await expect(shareBtn(host.page)).toBeVisible();
    await host.page.getByRole('button', { name: 'Compartilhar tela' }).click();
    const menu = host.page.locator('#screen-share-menu');
    await expect(menu).toBeVisible();
    const box = (await menu.boundingBox())!;
    const viewport = host.page.viewportSize()!;
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
    await host.page.getByRole('menuitemradio', { name: /1080p 30 fps/ }).click();
    await host.page.getByRole('button', { name: 'Transmitir', exact: true }).click();
    await expect(stopBtn(host.page)).toBeVisible();
    expect((await log(host.page)).pub[0]).toMatchObject({ type: 'start', quality: '1080p30' });

    // sala só com a transmissão: quem entra já abre a transmissão, sem clicar em nada (a transmissão É o vídeo)
    await guest.page.goto(`/?room=${code}`);
    await submitName(guest.page, 'Bia');
    await expect(canvas(guest.page)).toBeVisible();
    await expect.poll(async () => (await log(guest.page)).view).toContain('watch');
    await expect(guest.page.getByRole('button', { name: 'Assistir transmissão' })).toHaveCount(0);
    // sem vídeo na sala não há "Voltar ao vídeo"
    await expect(guest.page.getByRole('button', { name: 'Focar vídeo da sala' })).toHaveCount(0);

    const controls = guest.page.getByText('1080p30', { exact: true }).locator('..');
    await expect(controls).toHaveCSS('opacity', '1');
    await expect(controls).toHaveCSS('opacity', '0');
    await expect(controls).toHaveCSS('pointer-events', 'none');
    await expect(canvas(guest.page)).toBeVisible();

    await reveal(guest.page);
    await expect(controls).toHaveCSS('opacity', '1');
    await expect(controls).toHaveCSS('opacity', '0');

    await canvas(guest.page).dispatchEvent('pointerdown', { pointerType: 'touch' });
    await expect(controls).toHaveCSS('opacity', '1');
    await stopSharing(host.page);
    await expect.poll(() => host.room.screen).toBeNull();
    await closeAll(host.context, guest.context);
  });

  test('cancelar o seletor de tela não deixa transmissão no servidor nem alerta', async ({ browser }) => {
    const host = await user(browser);
    await host.page.addInitScript(() => {
      (window as unknown as { __cancelPicker: boolean }).__cancelPicker = true;
    });
    await createRoom(host.page, 'Ana');
    await waitReady(host.page);
    await expect.poll(() => host.room.screen).toBeNull();
    await revealRoomDock(host.page);
    await shareBtn(host.page).click();
    await host.page.getByRole('button', { name: 'Transmitir', exact: true }).click();
    await expect.poll(async () => (await log(host.page)).pub.map((e) => e.type)).toContain('start');
    await expect.poll(async () => (await log(host.page)).pub.map((e) => e.type)).toContain('stop');
    await expect.poll(() => host.room.screen).toBeNull();
    await expect(stopBtn(host.page)).toHaveCount(0);
    await expect(host.page.getByRole('alert')).toHaveCount(0);
    await revealRoomDock(host.page);
    await shareBtn(host.page).click();
    await expect(host.page.getByText('Você cancelou a seleção da tela.')).toBeVisible();
    await host.context.close();
  });

  test('recolhe e revela as barras do Host independentemente com deslocamento vertical', async ({ browser }) => {
    const host = await user(browser);
    await createRoom(host.page, 'Ana');
    await waitReady(host.page);
    await startSharing(host.page);
    const liveBar = stopBtn(host.page).locator('..');
    const dock = host.page.locator('#room-dock');
    await reveal(host.page);
    await expect(liveBar).toHaveCSS('opacity', '1');
    await expect(dock).toHaveCSS('opacity', '0');
    for (const bar of [liveBar, dock]) {
      await expect(bar).toHaveCSS('opacity', '0');
      await expect(bar).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 24)');
    }
    await revealRoomDock(host.page);
    await expect(dock).toHaveCSS('opacity', '1');
    await expect(dock).toHaveCSS('transform', 'none');
    await expect(liveBar).toHaveCSS('opacity', '0');
    await reveal(host.page);
    await expect(liveBar).toHaveCSS('opacity', '1');
    await expect(liveBar).toHaveCSS('transform', 'none');
    await expect(dock).toHaveCSS('opacity', '0');
  });

  test('o Host remove o vídeo atual sem fechar a sala, a fila ou a live', async ({ browser }) => {
    const host = await user(browser);
    const guest = await user(browser);
    const code = await createRoom(host.page, 'Ana');
    await joinRoom(guest.page, code, 'Bia');
    await waitReady(host.page);
    await host.page.getByLabel('Link para adicionar à fila').fill('http://127.0.0.1:3101/legendas.mkv');
    await host.page.getByRole('button', { name: 'Adicionar à fila' }).click();
    await expect(host.page.getByText('por Ana')).toBeVisible();
    await expect(guest.page.getByRole('button', { name: 'Remover vídeo da sala' })).toHaveCount(0);
    await startSharing(host.page);
    await watch(guest.page);
    await revealRoomDock(guest.page);
    await guest.page.getByRole('button', { name: 'Parar de assistir' }).click();
    await expect(canvas(guest.page)).toBeHidden();
    await revealRoomDock(host.page);
    await host.page.getByRole('button', { name: 'Remover vídeo da sala' }).click();
    const dialog = host.page.getByRole('alertdialog', { name: 'Remover o vídeo atual da sala?' });
    await expect(dialog.getByRole('button', { name: 'Cancelar' })).toBeFocused();
    await dialog.getByRole('button', { name: 'Cancelar' }).click();
    await expect(host.page.locator('#video-player-root')).toBeVisible();
    await revealRoomDock(host.page);
    await host.page.getByRole('button', { name: 'Remover vídeo da sala' }).click();
    await confirmRoomAction(host.page, 'Remover vídeo da sala');
    await expect(host.page.locator('#video-player-root')).toHaveCount(0);
    await expect(guest.page.locator('#video-player-root')).toHaveCount(0);
    await expect(canvas(guest.page)).toBeVisible();
    await expect.poll(async () => (await log(guest.page)).view).toContain('resume');
    await expect(guest.page.getByRole('button', { name: 'Focar vídeo da sala' })).toHaveCount(0);
    await expect(host.page.getByText('por Ana')).toBeVisible();
    await reveal(host.page);
    await stopSharing(host.page);
    await expect(host.page.getByRole('button', { name: 'Escolher vídeo' })).toBeVisible();
    await expect(guest.page.locator('#room-member-grid')).toBeVisible();
  });

  test('remover o vídeo durante a live mantém o mesmo alvo de tela cheia nativa', async ({ browser }) => {
    const host = await user(browser);
    let deliverClear: (() => void) | undefined;
    await host.page.routeWebSocket('**/api/ws', (route) => {
      const server = route.connectToServer();
      route.onMessage((message) => {
        if (JSON.parse(message.toString()).type === 'media:clear') deliverClear = () => server.send(message);
        else server.send(message);
      });
    });
    await createRoom(host.page, 'Ana');
    await waitReady(host.page);
    await startSharing(host.page);
    await revealRoomDock(host.page);
    await host.page.getByRole('button', { name: 'Remover vídeo da sala' }).click();
    await confirmRoomAction(host.page, 'Remover vídeo da sala');
    await expect.poll(() => Boolean(deliverClear)).toBe(true);

    await reveal(host.page);
    await host.page.getByRole('button', { name: 'Tela cheia (F)', exact: true }).click();
    await expect(host.page.locator(':fullscreen[data-room-player-stage]')).toBeVisible();
    const fullscreenElement = await host.page.evaluateHandle(() => document.fullscreenElement);

    deliverClear!();
    await expect(host.page.locator('#video-player-root')).toHaveCount(0);
    expect(await fullscreenElement.evaluate((element) => element === document.fullscreenElement)).toBe(true);
    await expect(host.page.locator('#room-dock')).toBeHidden();
    await expect(stopBtn(host.page)).toBeVisible();
    await fullscreenElement.dispose();
  });

  test('anima a primeira entrada na live e a alternância dentro da tela cheia', async ({ browser }) => {
    const host = await user(browser);
    const guest = await user(browser, { reducedMotion: 'no-preference' });
    const code = await createRoom(host.page, 'Ana');
    await waitReady(host.page);
    await joinRoom(guest.page, code, 'Bia');
    await waitReady(guest.page);
    await startSharing(host.page);

    const expansions = await guest.page.evaluateHandle(() => {
      const seen: boolean[] = [];
      new MutationObserver((records) => {
        for (const record of records) {
          if (record.target instanceof Element && record.target.matches('[data-source-expansion]') && record.addedNodes.length > 0) {
            seen.push(Boolean(record.target.closest(':fullscreen')));
          }
        }
      }).observe(document.body, { childList: true, subtree: true });
      return seen;
    });

    await watch(guest.page);
    await expect.poll(() => expansions.jsonValue()).toEqual([false]);

    await reveal(guest.page);
    await guest.page.getByRole('button', { name: 'Tela cheia (F)', exact: true }).click();
    const stage = guest.page.locator(':fullscreen[data-room-player-stage]');
    await expect(guest.page.locator('#room-dock')).toBeHidden();
    await reveal(guest.page);
    await stage.getByRole('button', { name: 'Focar vídeo da sala' }).click();
    await expect(video(guest.page)).toBeVisible();
    await expect.poll(() => expansions.jsonValue()).toEqual([false, true]);

    await guest.page.emulateMedia({ reducedMotion: 'reduce' });
    await reveal(guest.page);
    await stage.getByRole('button', { name: 'Focar transmissão' }).click();
    await expect(canvas(guest.page)).toBeVisible();
    await reveal(guest.page);
    await stage.getByRole('button', { name: 'Parar de assistir' }).click();
    await expect(canvas(guest.page)).toBeHidden();
    await reveal(guest.page);
    await stage.getByRole('button', { name: 'Assistir transmissão' }).click();
    await expectWatching(guest.page);
    expect(await expansions.jsonValue()).toEqual([false, true]);
    await expansions.dispose();
  });

  test('um vídeo que acaba durante a remoção preserva o próximo da fila', async ({ browser }) => {
    const host = await user(browser);
    // Atrasa a conclusão da remoção para controlar a ordem das duas ações.
    let sendClear: (() => void) | undefined;
    const queueTakes: string[] = [];
    await host.page.routeWebSocket('**/api/ws', (route) => {
      const server = route.connectToServer();
      route.onMessage((message) => {
        const type = JSON.parse(message.toString()).type;
        if (type === 'media:clear') {
          sendClear = () => server.send(message);
          return;
        }
        if (type === 'playlist:take') queueTakes.push(type);
        server.send(message);
      });
    });
    await createRoom(host.page, 'Ana');
    await waitReady(host.page);
    await host.page.getByLabel('Link para adicionar à fila').fill('http://127.0.0.1:3101/legendas.mkv');
    await host.page.getByRole('button', { name: 'Adicionar à fila' }).click();
    await expect(host.page.getByText('por Ana')).toBeVisible();
    await revealRoomDock(host.page);
    await host.page.getByRole('button', { name: 'Remover vídeo da sala' }).click();
    await confirmRoomAction(host.page, 'Remover vídeo da sala');
    await expect.poll(() => Boolean(sendClear)).toBe(true);

    await video(host.page).evaluate(async (element: HTMLVideoElement) => {
      element.muted = true;
      const ended = new Promise<void>((resolve) => element.addEventListener('ended', () => resolve(), { once: true }));
      element.currentTime = Math.max(0, element.duration - 1);
      await element.play();
      await ended;
    });
    sendClear!();
    await expect(video(host.page)).toHaveCount(0);
    expect(queueTakes).toHaveLength(0);
    await expect(host.page.getByText('por Ana')).toBeVisible();
  });

  test('um toque no palco em tela cheia revela a alternância nos controles da mídia', async ({ browser }) => {
    const host = await user(browser);
    const guest = await user(browser, { hasTouch: true, viewport: { width: 600, height: 800 } });
    const code = await createRoom(host.page, 'Ana');
    await waitReady(host.page);
    await joinRoom(guest.page, code, 'Bia');
    await startSharing(host.page);
    await watch(guest.page);
    await canvas(guest.page).tap();
    const fullscreen = guest.page.getByRole('button', { name: 'Tela cheia (F)', exact: true });
    await fullscreen.tap();
    const stage = guest.page.locator(':fullscreen[data-room-player-stage]');
    const liveBar = stage.locator('.lu-live-stage-bar');
    const dock = guest.page.locator('#room-dock');
    await expect(dock).toBeHidden();
    await expect(liveBar).toHaveCSS('opacity', '0');
    await canvas(guest.page).tap();
    await expect(liveBar).toHaveCSS('opacity', '1');
    await liveBar.getByRole('button', { name: 'Focar vídeo da sala' }).tap();
    await expect(video(guest.page)).toBeVisible();
    await stage.getByRole('button', { name: 'Focar transmissão' }).tap();
    await expect(canvas(guest.page)).toBeVisible();
    await expect(liveBar).toHaveCSS('opacity', '0');
    await expect(dock).toBeHidden();
  });

  test('o Host recarrega a página: a transmissão órfã é encerrada para todos', async ({ browser }) => {
    const host = await user(browser);
    const guest = await user(browser);
    const code = await createRoom(host.page, 'Ana');
    await joinRoom(guest.page, code, 'Bia');
    await waitReady(host.page);
    await startSharing(host.page);
    await watch(guest.page);
    await expect.poll(() => host.room.screen).toMatchObject({ live: true });
    const { hostId } = host.room.joined!;

    await Promise.all([
      expect(guest.page.getByText('A transmissão acabou')).toBeVisible({ timeout: 25_000 }),
      (async () => {
        await host.page.reload();
        await submitName(host.page, 'Ana');
      })(),
    ]);
    await expect.poll(() => host.room.joined).toMatchObject({
      roomId: code, hostId, assignedUserId: hostId, screen: null,
    });
    await expect.poll(() => guest.room.screen).toBeNull();
    await expect(stopBtn(host.page)).toHaveCount(0);
    await closeAll(host.context, guest.context);
  });

  test('queda só do WebSocket do Host mantém a captura e o espectador inscrito', async ({ browser }) => {
    const host = await user(browser);
    const guest = await user(browser);
    await trackRoomSocket(host.page);
    const code = await createRoom(host.page, 'Ana');
    await joinRoom(guest.page, code, 'Bia');
    await waitReady(host.page);
    await startSharing(host.page);
    await watch(guest.page);
    await expect.poll(() => host.room.screen).toMatchObject({ live: true });
    const { hostId } = host.room.joined!;
    const { sessionId } = host.room.screen!;
    const previousSocket = host.room.socket!;

    await Promise.all([
      previousSocket.waitForEvent('close'),
      host.page.evaluate(() => window.testRoomSocket!.close()),
    ]);
    await expect.poll(() => host.room.joined).toMatchObject({
      roomId: code, hostId, assignedUserId: hostId, screen: { sessionId, live: true },
    });
    expect(host.room.socket).not.toBe(previousSocket);
    await expect(stopBtn(host.page)).toBeVisible();
    await expect(canvas(guest.page)).toBeVisible();
    await expect(host.page.getByLabel(/Assistindo \(1\): Bia/)).toBeVisible();
    expect((await log(host.page)).pub.map((event) => event.type)).toEqual(['start']);
    expect((await log(guest.page)).view).toEqual(['watch']);
    await expect(guest.page.getByText('A transmissão acabou')).toHaveCount(0);

    await stopSharing(host.page);
    await expect.poll(() => host.room.screen).toBeNull();
    await closeAll(host.context, guest.context);
  });

  test('trocar o Host encerra a transmissão para todos', async ({ browser }) => {
    const host = await user(browser);
    const guest = await user(browser);
    const code = await createRoom(host.page, 'Ana');
    await joinRoom(guest.page, code, 'Bia');
    await waitReady(host.page);
    await startSharing(host.page);
    await watch(guest.page);
    const notice = expect(guest.page.getByText('A transmissão acabou')).toBeVisible({ timeout: 25_000 });
    await openParticipants(host.page);
    await host.page.getByRole('button', { name: 'Passar Host' }).first().click();
    await confirmRoomAction(host.page, 'Passar Host');
    await expect.poll(() => guest.room.screen).toBeNull();
    await notice;
    await closeAll(host.context, guest.context);
  });
});
