import { test, expect, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { getProgressStorageKey } from '../src/components/player/progress';
import { CHAPTERS_URL, FIXTURE_URL, createRoom, joinRoom, newUser, state, submitName, togglePlay, video, waitReady } from './helpers';

const ADDON_PORT = 3104;
const MANIFEST_URL = `http://127.0.0.1:${ADDON_PORT}/manifest.json`;
let addon: ChildProcess;

test.beforeAll(async () => {
  addon = spawn('node', ['e2e/fake-addon.mjs', String(ADDON_PORT)], { stdio: 'ignore' });
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(MANIFEST_URL)).ok) return;
    } catch {
      // ainda subindo
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('addon de teste não subiu');
});
test.afterAll(() => addon?.kill());

const SERIES_META = {
  id: 'tt2',
  type: 'series',
  name: 'Série Dois',
  poster: 'https://img.test/serie.jpg',
  genres: [],
  episodes: [
    { id: 'tt2:1:1', season: 1, episode: 1, title: 'Primeiro' },
    { id: 'tt2:1:2', season: 1, episode: 2, title: 'Segundo' },
  ],
};

async function setup(page: Page, seriesName = SERIES_META.name) {
  await page.addInitScript(
    ([key, manifestUrl, base]) => {
      if (localStorage.getItem(key) !== null) return;
      localStorage.setItem(key, JSON.stringify([{ id: 'fake1', name: 'Addon de teste', manifestUrl, base, stream: { types: ['movie', 'series'], idPrefixes: ['tt'] } }]));
    },
    ['lunio_addons', MANIFEST_URL, `http://127.0.0.1:${ADDON_PORT}`] as const
  );
  await page.route('**/api/catalog/**', async (route) => {
    const action = new URL(route.request().url()).pathname.split('/').pop();
    const json = (body: unknown) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (action === 'manifest') return json({ name: 'Fonte', isDefault: false, stale: false, rows: [] });
    if (action === 'meta') return json({ meta: { ...SERIES_META, name: seriesName } });
    return json({ score: null, failed: false });
  });
  // As capas do teste não existem
  await page.route('https://img.test/**', (route) => route.abort());
}

const playEpisodeOne = async (page: Page) => {
  await page.goto('/detail/series/tt2/tt2%3A1%3A1');
  await page.getByRole('button', { name: /Filme\.1080p\.H264\.mkv/ }).click();
  await submitName(page, 'Ana');
  await expect(page).toHaveURL(/\/room\/[A-Z0-9]+|\?room=[A-Z0-9]+/);
  await waitReady(page);
};
const seekAndPlay = (page: Page, seconds: number) =>
  video(page).evaluate(
    (v: HTMLVideoElement, t) => {
      v.muted = true;
      v.currentTime = t;
      void v.play();
    },
    seconds
  );
const stored = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem('lunio_continue') || '[]'));

test.describe('Continuar assistindo', () => {
  test('o título do episódio do catálogo aparece para o Host e o espectador ao abrir e ao tocar da fila', async ({ browser, page }) => {
    const guest = await newUser(browser);
    try {
      await setup(page);
      await page.route(`http://127.0.0.1:${ADDON_PORT}/stream/series/**`, (route) => {
        const episode = decodeURIComponent(route.request().url()).includes('tt2:1:2') ? 2 : 1;
        return route.fulfill({
          headers: { 'access-control-allow-origin': '*' },
          json: { streams: [{ name: 'Teste', title: 'Filme.1080p.H264.mkv', url: `${CHAPTERS_URL}?episode=${episode}` }] },
        });
      });
      await playEpisodeOne(page);
      await joinRoom(guest.page, await page.locator('#btn-room-code-copy').innerText(), 'Bia');
      await waitReady(guest.page);

      const heading = (target: Page) => target.locator('#player-media-title');
      for (const target of [page, guest.page]) {
        await expect(target.locator('#player-active-chapter-badge')).toHaveText('Cena inicial');
        await expect(heading(target)).toHaveText('Série Dois · S01E01 · Primeiro');
      }

      await page.getByRole('button', { name: 'Episódios', exact: true }).click();
      const episodes = page.locator('#player-episodes-overlay');
      await episodes.getByRole('button', { name: /Segundo/ }).click();
      await episodes.getByRole('menuitem', { name: 'Adicionar à fila' }).click();
      await episodes.getByRole('button', { name: /Filme\.1080p\.H264\.mkv/ }).click();
      await expect(episodes.getByRole('status')).toHaveText('Episódio adicionado à fila.');
      await episodes.getByRole('button', { name: 'Fechar' }).click();
      await page.getByRole('tab', { name: /Fila/ }).click();
      await page.getByRole('region', { name: 'Fila de vídeos' }).getByRole('button', { name: 'Tocar agora' }).click();

      for (const target of [page, guest.page]) {
        await expect(heading(target)).toHaveText('Série Dois · S01E02 · Segundo');
      }
    } finally {
      await guest.context.close();
    }
  });

  test('o título de uma sala antiga mantém o código do episódio até chegar o nome do catálogo', async ({ browser, page }) => {
    const guest = await newUser(browser);
    let releaseSearch!: () => void;
    const waitForSearch = new Promise<void>((resolve) => { releaseSearch = resolve; });
    try {
      await setup(page);
      await setup(guest.page);
      await guest.page.route((url) => url.pathname === '/api/catalog/search', async (route) => {
        await waitForSearch;
        await route.fulfill({ json: { groups: [{ metas: [
          { id: 'tt2', imdbId: 'tt2', name: 'Série Dois', type: 'series' },
          { id: 'mal:2', imdbId: 'tt2', name: 'Série Dois', type: 'series' },
        ] }] } });
      });
      await page.routeWebSocket('**/api/ws', (route) => {
        const server = route.connectToServer();
        route.onMessage((message) => {
          const packet = JSON.parse(message.toString());
          if (packet.type === 'media:set') delete packet.media.catalogTitle;
          server.send(JSON.stringify(packet));
        });
      });
      await page.route(`http://127.0.0.1:${ADDON_PORT}/stream/series/**`, (route) => {
        const episode = decodeURIComponent(route.request().url()).includes('tt2:1:2') ? 2 : 1;
        return route.fulfill({
          headers: { 'access-control-allow-origin': '*' },
          json: { streams: [{ name: 'Teste', title: 'Filme.1080p.H264.mkv', url: `${CHAPTERS_URL}?episode=${episode}` }] },
        });
      });

      await playEpisodeOne(page);
      await joinRoom(guest.page, await page.locator('#btn-room-code-copy').innerText(), 'Bia');
      const heading = guest.page.locator('#player-media-title');
      const chapter = guest.page.locator('#player-active-chapter-badge');
      await expect(chapter).toHaveText('Cena inicial');
      await expect(heading).toHaveText('Série Dois · S01E01');

      await page.getByRole('button', { name: 'Episódios', exact: true }).click();
      const episodes = page.locator('#player-episodes-overlay');
      await episodes.getByRole('button', { name: /Segundo/ }).click();
      await episodes.getByRole('menuitem', { name: 'Tocar agora' }).click();
      await episodes.getByRole('button', { name: /Filme\.1080p\.H264\.mkv/ }).click();
      await expect(heading).toHaveText('Série Dois · S01E02');
      await expect(chapter).toHaveText('Cena inicial');
      await expect(heading).toHaveText('Série Dois · S01E02');

      releaseSearch();
      await expect(heading).toHaveText('Série Dois · S01E02 · Segundo');
    } finally {
      releaseSearch();
      await guest.context.close();
    }
  });

  test('o Host adiciona um episódio direto à fila pelo player e continua com o menu ao tocá-lo', async ({ browser }) => {
    const title = ('Série Dois e a jornada muito longa por todos os mundos conhecidos. '.repeat(5)).slice(0, 290).trimEnd();
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    try {
      await setup(page, title);
      let releaseConfirmation: (() => void) | undefined;
      await page.routeWebSocket('**/api/ws', (client) => {
        const server = client.connectToServer();
        server.onMessage((message) => {
          const response = JSON.parse(message.toString());
          if (response.type === 'playlist:add:result' && response.result.status === 'added') {
            releaseConfirmation = () => client.send(message);
          } else {
            client.send(message);
          }
        });
      });
      await page.route(`http://127.0.0.1:${ADDON_PORT}/stream/series/**`, (route) => {
        const episode = decodeURIComponent(route.request().url()).includes('tt2:1:2') ? 2 : 1;
        return route.fulfill({
          headers: { 'access-control-allow-origin': '*' },
          json: { streams: [{ name: 'Teste', title: 'Filme.1080p.H264.mkv', url: `${FIXTURE_URL}?episode=${episode}` }] },
        });
      });
      await playEpisodeOne(page);
      await page.getByRole('button', { name: 'Episódios', exact: true }).click();
      const episodes = page.locator('#player-episodes-overlay');
      const second = episodes.getByRole('button', { name: /Segundo/ });
      const addToQueue = episodes.getByRole('menuitem', { name: 'Adicionar à fila' });
      const play = episodes.getByRole('menuitem', { name: 'Tocar agora' });
      const source = episodes.getByRole('button', { name: /Filme\.1080p\.H264\.mkv/ });
      const motion = await episodes.evaluateHandle((overlay) => {
        const seen = new Set<string>();
        const observer = new MutationObserver((records) => {
          for (const { target } of records) {
            if (!(target instanceof HTMLElement)) continue;
            const view = target.dataset.episodesView;
            const transform = target.style.transform;
            if (view && transform && transform !== 'none') {
              const x = new DOMMatrix(transform).m41;
              if (x !== 0) seen.add(`${view}:${x > 0 ? 'right' : 'left'}`);
            }
            if (target.hasAttribute('data-episode-queue-highlight') && Number(target.style.opacity) > 0) {
              seen.add('highlight');
            }
          }
        });
        observer.observe(overlay, { subtree: true, attributeFilter: ['style'] });
        return { seen, observer };
      });

      await second.focus();
      await second.press('Enter');
      await addToQueue.click();
      await expect.poll(() => motion.evaluate(({ seen }) => [...seen])).toContain('sources:right');
      await expect(episodes.getByRole('heading', { name: /S01E02.*Segundo/ })).toBeFocused();
      await motion.evaluate(({ seen }) => seen.clear());
      await source.click();
      await expect.poll(() => Boolean(releaseConfirmation)).toBe(true);
      await expect(source).toBeDisabled();
      await expect(episodes.getByRole('status')).toHaveText('Adicionando à fila…');
      releaseConfirmation?.();
      await expect(episodes.getByRole('status')).toHaveText('Episódio adicionado à fila.');
      await expect.poll(() => motion.evaluate(({ seen }) => [...seen])).toEqual(
        expect.arrayContaining(['list:left', 'highlight']),
      );
      await expect(second).toBeFocused();
      await expect.poll(async () => (await state(page)).src).toContain('episode%3D1');

      await page.emulateMedia({ reducedMotion: 'reduce' });
      await second.click();
      await addToQueue.click();
      await source.click();
      await expect(episodes.getByRole('alert')).toHaveText('Esse vídeo já está na fila.');
      await expect(source).toBeEnabled();
      await motion.evaluate(({ seen }) => seen.clear());
      await episodes.getByRole('button', { name: 'Voltar aos episódios' }).click();
      await expect(second).toBeFocused();
      expect(await motion.evaluate(({ seen }) => [...seen])).toEqual([]);
      await motion.evaluate(({ observer }) => observer.disconnect());
      await motion.dispose();
      await episodes.getByRole('button', { name: 'Fechar' }).click();

      await page.getByRole('tab', { name: /Pedidos/ }).click();
      await expect(page.getByText('Nenhum pedido pendente.')).toBeVisible();
      await page.getByRole('tab', { name: /Fila/ }).click();
      const row = page.getByRole('region', { name: 'Fila de vídeos' }).getByRole('listitem');
      const queuedTitle = row.getByText(`${title} · S01E02`, { exact: true });
      await expect(queuedTitle).toBeVisible();
      expect(await queuedTitle.evaluate((element) => getComputedStyle(element).whiteSpace)).toBe('normal');
      await expect(row.getByText('1', { exact: true })).toHaveCSS('font-size', '16px');
      await row.getByRole('button', { name: 'Tocar agora' }).click();
      await expect.poll(async () => (await state(page)).src).toContain('episode%3D2');
      await page.getByRole('button', { name: 'Episódios', exact: true }).click();
      await expect(episodes.getByRole('button', { name: /Segundo/ })).toContainText('Tocando');
      await episodes.getByRole('button', { name: /Segundo/ }).click();
      await play.click();
      await expect(episodes.getByText('Último usado', { exact: true })).toBeVisible();
      await episodes.getByRole('button', { name: 'Voltar aos episódios' }).click();
      await episodes.getByRole('button', { name: /Primeiro/ }).click();
      await play.click();
      await source.click();
      await expect.poll(async () => (await state(page)).src).toContain('episode%3D1');
    } finally {
      await page.close();
    }
  });

  test('o menu de contexto de um episódio no player aplica a ação à fonte selecionada', async ({ page }) => {
    await setup(page);
    await page.route(`http://127.0.0.1:${ADDON_PORT}/stream/series/**`, (route) => {
      const episode = decodeURIComponent(route.request().url()).includes('tt2:1:2') ? 2 : 1;
      return route.fulfill({
        headers: { 'access-control-allow-origin': '*' },
        json: { streams: [{ name: 'Teste', title: 'Filme.1080p.H264.mkv', url: `${FIXTURE_URL}?episode=${episode}` }] },
      });
    });
    await playEpisodeOne(page);
    await page.getByRole('button', { name: 'Episódios', exact: true }).click();
    const episodes = page.locator('#player-episodes-overlay');
    const second = episodes.getByRole('button', { name: /Segundo/ });
    const options = episodes.getByRole('button', { name: 'Opções do episódio' }).nth(1);
    const menu = episodes.getByRole('menu', { name: 'Opções do episódio' });
    const play = menu.getByRole('menuitem', { name: 'Tocar agora' });
    const queue = menu.getByRole('menuitem', { name: 'Adicionar à fila' });
    const source = episodes.getByRole('button', { name: /Filme\.1080p\.H264\.mkv/ });
    const repeatedActions = episodes.getByRole('button', { name: /^(Tocar agora|Adicionar à fila)$/ });

    await second.click({ button: 'right' });
    await expect(play).toBeFocused();
    await play.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(second).toBeVisible();
    await expect(second).toBeFocused();

    await options.click();
    await expect(options).toHaveAttribute('aria-expanded', 'true');
    await play.press('ArrowDown');
    await expect(queue).toBeFocused();
    await queue.press('Enter');
    await expect(episodes.getByText('Escolha uma fonte para adicionar à fila')).toBeVisible();
    await expect(source).toBeVisible();
    await expect(repeatedActions).toHaveCount(0);
    await source.click();
    await expect(episodes.getByRole('status')).toHaveText('Episódio adicionado à fila.');
    await expect.poll(async () => (await state(page)).src).toContain('episode%3D1');

    await second.press('Shift+F10');
    await play.click();
    await expect(episodes.getByRole('heading', { name: /S01E02.*Segundo/ })).toBeVisible();
    await expect(source).toBeVisible();
    await expect(repeatedActions).toHaveCount(0);
    await source.click();
    await expect.poll(async () => (await state(page)).src).toContain('episode%3D2');
  });

  test('reaproveita a edição entre episódios para tocar ou enfileirar e abre as fontes se ela faltar', async ({ page }) => {
    await setup(page);
    let offerMatchingRelease = true;
    await page.route(`http://127.0.0.1:${ADDON_PORT}/stream/series/**`, (route) => {
      const episode = decodeURIComponent(route.request().url()).includes('tt2:1:2') ? '02' : '01';
      const release = (group: string, resolution: string, variant: string, name: string) => ({
        name,
        url: `${FIXTURE_URL}?episode=${episode}&release=${variant}`,
        behaviorHints: { filename: `[${group}] Série Dois - ${episode} [${resolution}][H264][Multiple Subtitle].mkv` },
      });
      const alternatives = [
        release('AnotherGroup', '1080p', 'another', 'Outra equipe 1080p'),
        release('Erai-raws', '720p', '720p', 'Erai-raws 720p'),
      ];
      const streams = offerMatchingRelease
        ? [...alternatives, release('Erai-raws', '1080p', 'matching', 'Filme.1080p.H264.mkv')]
        : alternatives;
      return route.fulfill({ headers: { 'access-control-allow-origin': '*' }, json: { streams } });
    });
    await playEpisodeOne(page);
    const openEpisodes = page.getByRole('button', { name: 'Episódios', exact: true });
    const episodes = page.locator('#player-episodes-overlay');
    const addToQueue = episodes.getByRole('menuitem', { name: 'Adicionar à fila' });
    const play = episodes.getByRole('menuitem', { name: 'Tocar agora' });
    const first = episodes.getByRole('button', { name: /Primeiro/ });
    const second = episodes.getByRole('button', { name: /Segundo/ });
    await expect.poll(() => page.evaluate(() =>
      JSON.parse(sessionStorage.getItem('lunio_active_series_context') || '{}').releaseProfile,
    )).toMatch(/^[0-9a-f]{64}$/);

    await openEpisodes.click();
    await second.click();
    await addToQueue.click();
    await expect(episodes.getByRole('status')).toHaveText('Episódio adicionado à fila.');
    const queuedBadge = second.locator('[data-episode-thumbnail]').getByText('Na fila', { exact: true });
    await expect(queuedBadge).toBeVisible();
    await expect(queuedBadge).toHaveCSS('font-size', '12px');
    await expect(first.getByText('Na fila', { exact: true })).toHaveCount(0);
    await expect.poll(async () => (await state(page)).src).toContain('episode%3D01');
    await episodes.getByRole('button', { name: 'Fechar' }).click();

    await page.getByRole('tab', { name: /Fila/ }).click();
    await page.getByRole('region', { name: 'Fila de vídeos' }).getByRole('button', { name: 'Tocar agora' }).click();
    await expect.poll(async () => (await state(page)).src).toContain('episode%3D02%26release%3Dmatching');

    await openEpisodes.click();
    await expect(second).toContainText('Tocando');
    await expect(second.getByText('Na fila', { exact: true })).toHaveCount(0);
    await first.click();
    await play.click();
    await expect(episodes).toHaveCount(0);
    await expect.poll(async () => (await state(page)).src).toContain('episode%3D01%26release%3Dmatching');

    offerMatchingRelease = false;
    await openEpisodes.click();
    await second.click();
    await play.click();
    await expect(episodes.getByText('Escolha uma fonte para assistir')).toBeVisible();
    await expect.poll(async () => (await state(page)).src).toContain('episode%3D01');
    await episodes.getByRole('button', { name: /Outra equipe 1080p/ }).click();
    await expect.poll(async () => (await state(page)).src).toContain('episode%3D02%26release%3Danother');
  });

  for (const hasEquivalent of [true, false]) {
    test(`o cartão de próximo episódio ${hasEquivalent ? 'reaproveita a edição atual' : 'abre as fontes quando a edição atual falta'}`, async ({ page }) => {
      await setup(page);
      await page.route(`http://127.0.0.1:${ADDON_PORT}/stream/series/**`, (route) => {
        const episode = decodeURIComponent(route.request().url()).includes('tt2:1:2') ? '02' : '01';
        const release = (resolution: string, name: string) => ({
          name,
          url: `${FIXTURE_URL}?episode=${episode}&res=${resolution}`,
          behaviorHints: { filename: `[Erai-raws] Série Dois - ${episode} [${resolution}][H264][Multiple Subtitle].mkv` },
        });
        const alternative = release('720p', 'Erai-raws 720p');
        const streams = episode === '01' || hasEquivalent
          ? [alternative, release('1080p', 'Filme.1080p.H264.mkv')]
          : [alternative];
        return route.fulfill({ headers: { 'access-control-allow-origin': '*' }, json: { streams } });
      });
      await playEpisodeOne(page);
      await expect.poll(() => page.evaluate(() =>
        JSON.parse(sessionStorage.getItem('lunio_active_series_context') || '{}').releaseProfile,
      )).toMatch(/^[0-9a-f]{64}$/);

      await seekAndPlay(page, 106);
      await page.getByRole('button', { name: 'Escolher fonte do próximo' }).click();
      const overlay = page.locator('#player-episodes-overlay');
      if (hasEquivalent) {
        await expect.poll(async () => (await state(page)).src).toContain('episode%3D02%26res%3D1080p');
        await expect(overlay).toHaveCount(0);
      } else {
        await expect(overlay.getByRole('button', { name: /Erai-raws 720p/ })).toBeVisible();
        await expect.poll(async () => (await state(page)).src).toContain('episode%3D01%26res%3D1080p');
      }
    });
  }

  test('guarda título, episódio e posição (sem o link), aparece no catálogo e o vídeo reabre onde parou', async ({ browser }) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await setup(page);
    let token = 'original';
    await page.route(`http://127.0.0.1:${ADDON_PORT}/stream/series/**`, (route) => route.fulfill({
      headers: { 'access-control-allow-origin': '*' },
      json: { streams: [
        { name: 'Outra fonte', title: 'Outro.1080p.H264.mkv', url: `${FIXTURE_URL}?variant=2`, behaviorHints: { filename: 'Filme.1080p.H264.mkv' } },
        { name: 'Teste', title: 'Filme.1080p.H264.mkv', url: `${FIXTURE_URL}?token=${token}`, behaviorHints: { filename: 'Filme.1080p.H264.mkv' } },
      ] },
    }));
    await playEpisodeOne(page);
    await seekAndPlay(page, 40);
    await expect.poll(async () => (await stored(page))[0]?.position ?? 0, { timeout: 20_000 }).toBeGreaterThanOrEqual(35);

    const entry = (await stored(page))[0];
    expect(entry).toMatchObject({ type: 'series', id: 'tt2', name: 'Série Dois', videoId: 'tt2:1:1', season: 1, episode: 1 });
    expect(JSON.stringify(entry)).not.toContain('127.0.0.1:3101'); // nunca o link do stream
    const lastRelease = await page.evaluate(() => localStorage.getItem('lunio_last_releases') || '');
    expect(lastRelease).not.toContain('127.0.0.1:3101');
    expect(lastRelease).not.toContain('original');

    await page.goto('/catalog');
    const row = page.getByRole('region', { name: 'Continuar assistindo' });
    await expect(row).toBeVisible();
    await expect(row.getByText('Série Dois')).toBeVisible();
    await expect(row.getByText('S01E01')).toBeVisible();
    const posterProgress = row.getByRole('progressbar');
    await expect(posterProgress).toBeVisible();
    const percent = (await posterProgress.getAttribute('aria-valuenow'))!;

    // A volta ao episódio destaca o release, mesmo com o link renovado pelo addon.
    token = 'renovado';
    await row.getByText('Série Dois').click();
    await expect.poll(() => new URL(page.url()).pathname).toBe('/detail/series/tt2/tt2%3A1%3A1');
    await page.getByRole('button', { name: 'Episódios', exact: true }).click();
    const episodeList = page.getByRole('region', { name: 'Episódios' });
    const firstEpisode = episodeList.getByRole('button', { name: /Primeiro/ });
    await expect(firstEpisode.getByRole('progressbar')).toHaveAttribute('aria-valuenow', percent);
    await expect(firstEpisode.getByText('2 min para terminar', { exact: true })).toBeVisible();
    const secondEpisode = episodeList.getByRole('button', { name: /Segundo/ });
    await expect(secondEpisode.getByRole('progressbar')).toHaveCount(0);
    await expect(secondEpisode.getByText(/min para terminar/)).toHaveCount(0);
    await firstEpisode.click();
    await expect(page.getByText(/Retoma em \d{2}:\d{2}/)).toBeVisible(); // avisa antes de escolher o stream
    const firstRelease = page.getByRole('list', { name: 'Onde assistir' }).getByRole('button').first();
    await expect(firstRelease).toContainText('Último usado');
    await expect(firstRelease).toContainText('Filme.1080p.H264.mkv');
    await firstRelease.click();
    await submitName(page, 'Ana');
    await expect(page).toHaveURL(/\/room\/[A-Z0-9]+|\?room=[A-Z0-9]+/);
    await waitReady(page);
    await expect.poll(async () => (await state(page)).t, { timeout: 30_000 }).toBeGreaterThanOrEqual(35);
    await page.goto('/detail/series/tt2/tt2%3A1%3A2');
    await expect(page.getByRole('list', { name: 'Onde assistir' }).getByRole('button').first()).toContainText('Outro.1080p.H264.mkv');
    await expect(page.getByText('Último usado', { exact: true })).toHaveCount(0);
    await page.close();
  });

  test('passar de 85% marca o episódio como assistido e põe o próximo na fileira', async ({ browser }) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await setup(page);
    await playEpisodeOne(page);
    await seekAndPlay(page, 30);
    await expect.poll(async () => (await stored(page))[0]?.position ?? 0, { timeout: 20_000 }).toBeGreaterThanOrEqual(25);
    const duration = await video(page).evaluate((v: HTMLVideoElement) => v.duration);
    await seekAndPlay(page, duration * 0.86);
    await expect.poll(async () => (await stored(page))[0]?.next ?? false, { timeout: 5_000 }).toBe(true);

    await page.goto('/catalog');
    const row = page.getByRole('region', { name: 'Continuar assistindo' });
    await expect(row.getByText('Próximo · S01E02')).toBeVisible();
    await expect(row.getByRole('progressbar')).toHaveCount(0);

    await row.getByText('Série Dois').hover();
    await row.getByRole('button', { name: 'Tirar de Continuar assistindo' }).click();
    await expect(page.getByRole('region', { name: 'Continuar assistindo' })).toHaveCount(0);
    expect(await stored(page)).toEqual([]);

    await page.goto('/detail/series/tt2');
    const episodes = page.getByRole('region', { name: 'Episódios' });
    const first = episodes.getByRole('button', { name: /Primeiro/ });
    await expect(first.getByTitle('Assistido')).toBeVisible();
    await expect(first.getByRole('progressbar')).toHaveCount(0);
    await expect(first.getByText(/min para terminar/)).toHaveCount(0);
    await expect(episodes.getByRole('button', { name: /Segundo/ }).getByTitle('Assistido')).toHaveCount(0);

    // Um registro por URL de versões anteriores também não oferece retomada de episódio assistido.
    await page.evaluate((key) => localStorage.setItem(key, '110'), getProgressStorageKey(FIXTURE_URL));
    await playEpisodeOne(page);
    await expect(page.getByText('Continuar de onde parou?', { exact: true })).toHaveCount(0);
    await page.close();
  });

  test('o Host recarrega e ainda conclui o episódio do catálogo na mesma sala', async ({ page }) => {
    await setup(page);
    await playEpisodeOne(page);
    await seekAndPlay(page, 40);
    await expect.poll(async () => (await stored(page))[0]?.position ?? 0).toBeGreaterThanOrEqual(35);
    await togglePlay(page);
    await expect.poll(async () => (await state(page)).paused).toBe(true);

    await page.evaluate(() => sessionStorage.removeItem('lunio_active_series_context'));
    await page.reload();
    await submitName(page, 'Ana');
    await waitReady(page);
    await expect.poll(async () => (await state(page)).t).toBeGreaterThanOrEqual(35);
    const duration = await video(page).evaluate((v: HTMLVideoElement) => v.duration);
    await seekAndPlay(page, duration * 0.86);
    await expect.poll(async () => (await stored(page))[0]?.videoId).toBe('tt2:1:2');
    await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('lunio_watched_episodes') ?? '[]'))).toContain('tt2:1:1');
  });

  test('um vídeo colado (fora do catálogo) não entra na lista', async ({ browser }) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await setup(page);
    await createRoom(page, 'Ana', FIXTURE_URL);
    await waitReady(page);
    await seekAndPlay(page, 40);
    await page.waitForTimeout(7000);
    expect(await stored(page)).toEqual([]);
    await page.close();
  });

  test('"Recomeçar do início" tira a retomada: o vídeo abre do zero e o título sai da fileira', async ({ browser }) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await setup(page);
    await playEpisodeOne(page);
    await seekAndPlay(page, 40);
    await expect.poll(async () => (await stored(page))[0]?.position ?? 0, { timeout: 20_000 }).toBeGreaterThanOrEqual(35);

    await page.goto('/detail/series/tt2/tt2%3A1%3A1');
    await expect(page.getByText(/Retoma em \d{2}:\d{2}/)).toBeVisible();
    await page.getByRole('button', { name: 'Recomeçar do início' }).click();
    await expect(page.getByText(/Retoma em/)).toHaveCount(0);
    expect(await stored(page)).toEqual([]);

    await page.getByRole('button', { name: /Filme\.1080p\.H264\.mkv/ }).click();
    await submitName(page, 'Ana');
    await expect(page).toHaveURL(/\/room\/[A-Z0-9]+|\?room=[A-Z0-9]+/);
    await waitReady(page);
    await page.waitForTimeout(1500);
    expect((await state(page)).t).toBeLessThan(10);
    await page.close();
  });
});
