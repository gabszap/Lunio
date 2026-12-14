import { expect, test, type Page } from '@playwright/test';
import { createRoom, newUser, video, waitReady } from './helpers';

/**
 * O servidor nunca recodifica vídeo: quem decodifica é o navegador. Quando ele não decodifica o codec do arquivo, o
 * áudio toca e a imagem não aparece, sem erro. O player avisa. Aqui o resultado esperado depende do que ESTE
 * navegador de teste decodifica (o Chromium do Playwright não decodifica HEVC), então o teste pergunta a ele antes.
 */

const BASE = 'http://127.0.0.1:3101';

const canDecode = (page: Page, contentType: string) =>
  page.evaluate((ct) => document.createElement('video').canPlayType(ct) !== '', contentType);

async function fixtureExists(page: Page, name: string) {
  return (await page.request.head(`${BASE}/${name}`)).ok();
}

const CASES = [
  { file: 'codec-hevc.mkv', label: 'HEVC (H.265)', type: 'video/mp4; codecs="hvc1.1.6.L153.B0"' },
  { file: 'codec-hevc10.mkv', label: 'HEVC (H.265) 10 bits', type: 'video/mp4; codecs="hvc1.2.4.L153.B0"' },
  { file: 'codec-av1.mkv', label: 'AV1', type: 'video/mp4; codecs="av01.0.13M.08"' },
  { file: 'codec-h264-10bit.mkv', label: 'H.264 10 bits', type: 'video/mp4; codecs="avc1.6E0033"' },
];

for (const c of CASES) {
  test(`${c.label}: o aviso aparece se e só se este navegador não decodifica`, async ({ browser }) => {
    const { context, page } = await newUser(browser);
    test.skip(!(await fixtureExists(page, c.file)), `o FFmpeg local não gerou ${c.file}`);
    const supported = await canDecode(page, c.type);

    await createRoom(page, 'Ana', `${BASE}/${c.file}`);
    const notice = page.locator('#video-codec-notice');
    if (supported) {
      // Dá tempo de a leitura das faixas e do vídeo acontecerem e confere que nada foi avisado
      await expect.poll(async () => (await page.evaluate(() => document.querySelector('video')?.readyState ?? 0)), { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
      await page.waitForTimeout(2500);
      await expect(notice).toHaveCount(0);
    } else {
      await expect(notice).toBeVisible({ timeout: 20_000 });
      await expect(notice).toContainText('Este vídeo pode não aparecer');
      await notice.getByRole('button', { name: 'Fechar aviso' }).click();
      await expect(notice).toHaveCount(0);
    }
    await context.close();
  });
}

test('H.264 comum não gera aviso', async ({ browser }) => {
  const { context, page } = await newUser(browser);
  await createRoom(page, 'Ana');
  await expect.poll(async () => (await page.evaluate(() => document.querySelector('video')?.readyState ?? 0)), { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
  await page.waitForTimeout(2500);
  await expect(page.locator('#video-codec-notice')).toHaveCount(0);
  await context.close();
});

test('as estatísticas mostram a posição com a porcentagem do vídeo', async ({ page }) => {
  await createRoom(page, 'Ana');
  await waitReady(page);
  await video(page).evaluate((element: HTMLVideoElement) => {
    element.currentTime = element.duration * 0.805;
  });
  await page.keyboard.press('i');
  await expect(page.locator('#video-stats-overlay')).toContainText('01:36 (80%) / 02:00');
});

test('áudio principal em Dolby Digital (AC-3) aciona conversão automática via HLS sem precisar trocar de faixa', async ({ browser }) => {
  const { context, page } = await newUser(browser);
  try {
    test.skip(!(await fixtureExists(page, 'audio-ac3.mkv')), 'o FFmpeg local não gerou audio-ac3.mkv');
    const ac3Native = await canDecode(page, 'audio/mp4; codecs="ac-3"');

    const hlsRequests: string[] = [];
    page.on('request', (req) => {
      if (req.url().includes('/api/hls/')) hlsRequests.push(req.url());
    });

    await createRoom(page, 'Ana', `${BASE}/audio-ac3.mkv`);

    if (!ac3Native) {
      // Sem suporte nativo a AC-3: aciona HLS compartilhado automaticamente (vídeo copiado + áudio AAC)
      await expect.poll(() => hlsRequests.some((u) => u.includes('/api/hls/start')), { timeout: 20_000 }).toBe(true);
      await expect.poll(() => hlsRequests.some((u) => /\.ts(\?|$)/.test(u)), { timeout: 25_000 }).toBe(true);
      await expect.poll(async () => page.evaluate(() => document.querySelector('video')?.readyState ?? 0), { timeout: 20_000 }).toBeGreaterThanOrEqual(2);

      // Reproduz com o áudio convertido e não exibe aviso de codec de vídeo incompatível
      await page.evaluate(() => document.querySelector('video')?.play());
      await expect.poll(async () => page.evaluate(() => document.querySelector('video')?.currentTime ?? 0), { timeout: 15_000 }).toBeGreaterThan(0.5);
      await expect(page.locator('#video-codec-notice')).toHaveCount(0);
    } else {
      await expect.poll(async () => page.evaluate(() => document.querySelector('video')?.readyState ?? 0), { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
      expect(hlsRequests).toHaveLength(0);
    }

    // Topo exibe o codec real (H.264), seletor de áudio exibe DD + canais + bitrate + Padrão e a barra de membros recolhe/expande
    await expect(page.locator('#player-ui-overlay')).toContainText('H.264');
    await page.locator('#btn-audio-tracks-toggle').click();
    const audioMenu = page.locator('#audio-tracks-popover-menu');
    await expect(audioMenu).toBeVisible();
    await expect(audioMenu).toContainText('DD');
    await expect(audioMenu).toContainText('1.0');
    await expect(audioMenu).toContainText('192 kbps');
    await expect(audioMenu).toContainText('Padrão');
    await page.keyboard.press('Escape');

    // Tecla I abre e fecha o painel de estatísticas do vídeo (estilo mpv)
    await page.keyboard.press('i');
    const statsOverlay = page.locator('#video-stats-overlay');
    await expect(statsOverlay).toBeVisible();
    await expect(statsOverlay).toContainText('H.264');
    await expect(statsOverlay).toContainText('320×180');
    await page.keyboard.press('i');
    await expect(statsOverlay).toHaveCount(0);

    await expect(page.locator('#room-member-strip')).toBeVisible();
    await page.locator('#btn-toggle-member-strip').click({ force: true });
    await expect(page.locator('#room-member-strip')).toHaveCount(0);
    await page.locator('#btn-toggle-member-strip').click({ force: true });
    await expect(page.locator('#room-member-strip')).toBeVisible();
  } finally {
    await context.close();
  }
});
