import { test, expect } from '@playwright/test';
import { SUBTITLES_URL, confirmRoomAction, createRoom, joinRoom, newUser, openParticipants, revealRoomDock, state, submitName, togglePlay, trackHls, video, waitReady } from './helpers';

const pickPortugueseAudio = async (page: import('@playwright/test').Page) => {
  await page.getByRole('button', { name: 'Faixas de áudio' }).click();
  await page.getByRole('menuitemradio', { name: /Português/ }).click();
};

test.describe('Watch Party', () => {
  test('a barra da sala aparece na borda inferior sem depender de uma transmissão', async ({ browser }) => {
    const host = await newUser(browser);
    try {
      await createRoom(host.page, 'Ana');
      await waitReady(host.page);
      const dock = host.page.locator('#room-dock');
      await host.page.mouse.move(500, 300, { steps: 4 });
      await expect(dock).toHaveAttribute('data-live-controls-hidden', 'true');
      await expect(dock).toHaveCSS('opacity', '0');
      await expect(dock).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 24)');
      await revealRoomDock(host.page);
      await expect(dock).toHaveCSS('opacity', '1');
      await expect(dock).toHaveCSS('transform', 'none');
      await host.page.mouse.move(520, 320);
      await expect(dock).toHaveCSS('opacity', '0');
      await revealRoomDock(host.page);
      await host.page.locator('#btn-dock-share').click();
      await expect(host.page.getByRole('menuitem', { name: 'Link da sala' })).toBeVisible();
      await host.page.mouse.move(500, 300);
      await expect(dock).toHaveCSS('opacity', '1');
    } finally {
      await host.context.close();
    }
  });

  test('em celular deitado o cabeçalho cabe em uma linha e o vídeo mantém espaço para os controles', async ({ browser }) => {
    const host = await newUser(browser, { isMobile: true, hasTouch: true, viewport: { width: 844, height: 300 } });
    const { page } = host;
    try {
      await page.addInitScript(() => Object.defineProperty(HTMLElement.prototype, 'requestFullscreen', { value: undefined }));
      await createRoom(page, 'Ana', SUBTITLES_URL);
      await waitReady(page);
      const header = page.getByRole('banner');
      const stage = page.locator('.room-stage-container');
      const dock = page.locator('#room-dock');
      const members = page.locator('#room-member-strip');
      const sidebarToggle = page.getByRole('button', { name: 'Abrir barra lateral' });
      const link = page.getByRole('textbox', { name: 'Link para adicionar à fila' });
      const duration = header.getByLabel('Duração da sala');
      const headerBox = (await header.boundingBox())!;
      const stageBox = (await stage.boundingBox())!;
      const durationBox = (await duration.boundingBox())!;
      const toggleBox = (await sidebarToggle.boundingBox())!;
      const linkBox = (await link.boundingBox())!;
      expect(headerBox.height).toBeLessThanOrEqual(44);
      expect(durationBox.x + durationBox.width).toBeLessThanOrEqual(toggleBox.x);
      expect(toggleBox.x + toggleBox.width).toBeLessThanOrEqual(linkBox.x);
      expect(stageBox.height).toBeGreaterThan(170);

      await stage.tap({ position: { x: 60, y: stageBox.height / 2 } });
      await expect(dock).toHaveCSS('opacity', '1');
      const dockBox = (await dock.boundingBox())!;
      const membersBox = (await members.boundingBox())!;
      expect(membersBox.x + membersBox.width).toBeLessThanOrEqual(dockBox.x);
      expect(Math.abs(membersBox.y - dockBox.y)).toBeLessThanOrEqual(3);

      await page.getByRole('button', { name: 'Legendas (C)' }).tap();
      const subtitleMenu = page.getByRole('dialog', { name: 'Legendas', exact: true });
      await expect(subtitleMenu).toBeVisible();
      const menuBox = (await subtitleMenu.boundingBox())!;
      expect(menuBox.y).toBeGreaterThanOrEqual(stageBox.y);
      expect(menuBox.y + menuBox.height).toBeLessThanOrEqual(stageBox.y + stageBox.height);
      await subtitleMenu.getByRole('button', { name: 'Fechar' }).tap();

      await sidebarToggle.tap();
      await expect(page.getByRole('tab', { name: 'Chat' })).toBeVisible();
      expect((await stage.boundingBox())!.width).toBe(stageBox.width);
      await page.getByRole('button', { name: 'Fechar painel' }).tap();

      await page.getByRole('button', { name: 'Tela cheia (F)', exact: true }).tap();
      await expect(page.locator('[data-room-player-stage].window-fullscreen')).toBeVisible();
      await expect(dock).toBeHidden();
      await page.getByRole('button', { name: 'Legendas (C)' }).tap();
      await expect(subtitleMenu).toBeVisible();
      await expect(dock).toBeHidden();
      await subtitleMenu.getByRole('button', { name: 'Fechar' }).tap();
      await page.getByRole('button', { name: 'Sair da tela cheia (F)', exact: true }).tap();
      await expect(dock).toBeVisible();
    } finally {
      await host.context.close();
    }
  });

  test('fila: quando o vídeo acaba, o próximo começa sozinho para todos', async ({ browser }) => {
    const host = await newUser(browser);
    const guest = await newUser(browser);
    const code = await createRoom(host.page, 'Ana');
    await joinRoom(guest.page, code, 'Bia');
    await waitReady(host.page);
    await waitReady(guest.page);

    await host.page.getByLabel('Link para adicionar à fila').fill(SUBTITLES_URL);
    await host.page.getByRole('button', { name: 'Adicionar à fila' }).click();
    await expect(host.page.getByText('por Ana')).toBeVisible();

    // Leva o vídeo para 1 s do fim e deixa acabar
    await video(host.page).evaluate((v: HTMLVideoElement) => {
      v.muted = true;
      v.currentTime = Math.max(0, v.duration - 1);
      void v.play();
    });
    await expect.poll(async () => (await state(host.page)).src, { timeout: 40_000 }).toContain('legendas');
    await expect.poll(async () => (await state(guest.page)).src, { timeout: 40_000 }).toMatch(/url=lk_[\w-]{22}/);
    await expect(host.page.getByText('A fila está vazia.')).toBeVisible();
    // e começa a tocar sem ninguém apertar play
    await expect.poll(async () => (await state(host.page)).paused, { timeout: 30_000 }).toBe(false);

    await host.context.close();
    await guest.context.close();
  });

  test('fila: com áudio alternativo escolhido, o próximo vídeo começa do zero e deixa pausar', async ({ browser }) => {
    const host = await newUser(browser);
    await createRoom(host.page, 'Ana');
    await waitReady(host.page);
    await pickPortugueseAudio(host.page);
    await togglePlay(host.page);
    await expect.poll(async () => (await state(host.page)).t, { timeout: 30_000 }).toBeGreaterThan(2);

    await host.page.getByLabel('Link para adicionar à fila').fill(SUBTITLES_URL);
    await host.page.getByRole('button', { name: 'Adicionar à fila' }).click();
    await expect(host.page.getByText('por Ana')).toBeVisible();

    // Chega ao fim do vídeo: o próximo da fila entra
    await video(host.page).evaluate((v: HTMLVideoElement) => {
      v.currentTime = Math.max(0, v.duration - 1);
    });
    await expect.poll(async () => (await state(host.page)).src, { timeout: 40_000 }).toContain('legendas');

    // O novo vídeo começa do início (não do ponto em que o anterior acabou) e toca
    await expect.poll(async () => (await state(host.page)).paused, { timeout: 30_000 }).toBe(false);
    expect((await state(host.page)).t).toBeLessThan(12);

    // e pausar funciona (antes ele voltava a dar play sozinho em loop)
    await togglePlay(host.page);
    await expect.poll(async () => (await state(host.page)).paused).toBe(true);
    await host.page.waitForTimeout(2500);
    expect((await state(host.page)).paused).toBe(true);

    await host.context.close();
  });

  test('fila: botão "próximo" fica desativado sem itens e pula para o próximo sem perguntar se quer continuar', async ({ browser }) => {
    const host = await newUser(browser);
    await createRoom(host.page, 'Ana');
    await waitReady(host.page);
    // o próximo vídeo já tem progresso salvo (antes isso mostrava "Continuar de onde parou?")
    await host.page.evaluate((u) => localStorage.setItem(`lunio_progress_${encodeURIComponent(u.slice(0, 100))}`, '60'), SUBTITLES_URL);

    // sem itens: cinza e sem ação
    const next = host.page.locator('#btn-next-in-queue');
    await expect(next).toBeVisible();
    await expect(next).toBeDisabled();

    // com um item: ativo; clicar toca o item
    await host.page.getByLabel('Link para adicionar à fila').fill(SUBTITLES_URL);
    await host.page.getByRole('button', { name: 'Adicionar à fila' }).click();
    await expect(next).toBeEnabled();
    await next.click();
    await expect.poll(async () => (await state(host.page)).src, { timeout: 30_000 }).toContain('legendas');
    await expect(host.page.getByText('A fila está vazia.')).toBeVisible();
    await expect(next).toBeDisabled();
    // vídeo vindo da fila não pergunta se quer continuar de onde parou
    await expect(host.page.getByText('Continuar de onde parou?')).toHaveCount(0);

    await host.context.close();
  });

  test('pedidos: o espectador sugere um vídeo, o Host toca agora e o vídeo troca para todos com link opaco', async ({ browser }) => {
    const host = await newUser(browser);
    const guest = await newUser(browser);
    const code = await createRoom(host.page, 'Ana');
    await joinRoom(guest.page, code, 'Bia');
    await waitReady(host.page);
    await waitReady(guest.page);

    // Bia (espectador) envia um link pelo campo superior → entra na aba Pedidos
    await guest.page.getByLabel('Sugerir link para a sala').fill(SUBTITLES_URL);
    await guest.page.getByRole('button', { name: 'Enviar pedido' }).click();
    await expect(guest.page.getByText('Pedido por Bia')).toBeVisible();

    // O Host abre a aba Pedidos, vê o pedido da Bia e clica em Tocar agora
    await host.page.getByRole('tab', { name: /Pedidos/ }).click();
    await expect(host.page.getByText('Pedido por Bia')).toBeVisible();
    await host.page.getByRole('button', { name: 'Tocar agora' }).click();

    // Os pedidos esvaziam nos dois e o vídeo trocou nos dois
    await expect(host.page.getByText('Nenhum pedido pendente.')).toBeVisible();
    await expect(guest.page.getByText('Nenhum pedido pendente.')).toBeVisible();
    // O link é de quem pediu (Bia): o Host, que só toca, recebe um id no lugar
    await expect.poll(async () => (await state(guest.page)).src, { timeout: 30_000 }).toContain('legendas');
    await expect.poll(async () => (await state(host.page)).src, { timeout: 30_000 }).toMatch(/url=lk_[\w-]{22}/);

    await host.context.close();
    await guest.context.close();
  });

  test('pedidos recolhem ao sair, a aprovação destaca a fila e a recusa aparece no chat', async ({ browser }) => {
    const host = await newUser(browser);
    const guest = await newUser(browser);
    try {
      const code = await createRoom(host.page, 'Ana');
      await joinRoom(guest.page, code, 'Bia');
      await guest.page.getByLabel('Sugerir link para a sala').fill(SUBTITLES_URL);
      await guest.page.getByRole('button', { name: 'Enviar pedido' }).click();
      await host.page.getByRole('tab', { name: /Pedidos/ }).click();
      const motion = await host.page.locator('[data-room-sidebar]').evaluateHandle((sidebar) => {
        const seen = new Set<string>();
        new MutationObserver((records) => {
          for (const { target } of records) {
            if (!(target instanceof HTMLElement)) continue;
            if (target.matches('[data-request-row]') && target.style.height) seen.add('recolheu');
            if (target.matches('[data-request-queue-count]') && target.style.transform.includes('scale')) seen.add('destacou');
          }
        }).observe(sidebar, { subtree: true, attributeFilter: ['style'] });
        return seen;
      });
      await host.page.getByRole('button', { name: 'Recusar pedido' }).click();
      await expect(host.page.getByText('Nenhum pedido pendente.')).toBeVisible();
      expect(await motion.evaluate((seen) => [...seen])).toEqual(['recolheu']);
      for (const page of [host.page, guest.page]) {
        await page.getByRole('tab', { name: /Chat/ }).click();
        await expect(page.getByText(/Ana recusou o pedido: ".*legendas.*"/i)).toBeVisible();
      }

      await guest.page.getByLabel('Sugerir link para a sala').fill(SUBTITLES_URL);
      await guest.page.getByRole('button', { name: 'Enviar pedido' }).click();
      await host.page.getByRole('tab', { name: /Pedidos/ }).click();
      await motion.evaluate((seen) => seen.clear());
      await host.page.getByRole('button', { name: 'Aprovar para a fila' }).click();
      await expect(host.page.getByRole('tab', { name: /^Fila 1$/ })).toBeVisible();
      await expect.poll(() => motion.evaluate((seen) => [...seen])).toEqual(expect.arrayContaining(['recolheu', 'destacou']));
      await expect(host.page.getByText('Nenhum pedido pendente.')).toBeVisible();
      await host.page.getByRole('tab', { name: /^Fila 1$/ }).click();
      await expect(host.page.getByRole('region', { name: 'Fila de vídeos' }).getByRole('listitem')).toHaveCount(1);
      await motion.dispose();
    } finally {
      await host.context.close();
      await guest.context.close();
    }
  });

  test('fila: o Host arrasta um item para outra posição e o espectador vê a nova ordem', async ({ browser }) => {
    const host = await newUser(browser);
    const guest = await newUser(browser);
    const code = await createRoom(host.page, 'Ana');
    await joinRoom(guest.page, code, 'Bia');
    await waitReady(host.page);
    await waitReady(guest.page);

    for (const n of [1, 2, 3]) {
      await host.page.getByLabel('Link para adicionar à fila').fill(`http://127.0.0.1:3101/ep${n}.mkv`);
      await host.page.getByRole('button', { name: 'Adicionar à fila' }).click();
      await expect(host.page.getByText(`ep${n}`, { exact: true })).toBeVisible();
    }
    await guest.page.getByRole('tab', { name: /Fila/ }).click();
    const titles = (page: typeof host.page) => page.getByRole('region', { name: 'Fila de vídeos' }).locator('[data-queue-title]').allInnerTexts();
    await expect.poll(() => titles(host.page)).toEqual(['ep1', 'ep2', 'ep3']);
    await expect.poll(() => titles(guest.page)).toEqual(['ep1', 'ep2', 'ep3']);

    // Só o Host tem a alça de arrastar
    await expect(guest.page.getByRole('button', { name: 'Arrastar para reordenar' })).toHaveCount(0);

    // Arrasta o 1º item até abaixo do 3º
    const handles = host.page.getByRole('button', { name: 'Arrastar para reordenar' });
    await handles.nth(0).scrollIntoViewIfNeeded();
    await handles.nth(2).scrollIntoViewIfNeeded();
    const first = (await handles.nth(0).boundingBox())!;
    const last = (await handles.nth(2).boundingBox())!;
    await host.page.mouse.move(first.x + first.width / 2, first.y + first.height / 2);
    await host.page.mouse.down();
    await host.page.mouse.move(first.x + first.width / 2, (first.y + last.y) / 2, { steps: 6 });
    await host.page.mouse.move(last.x + last.width / 2, last.y + last.height / 2 + 20, { steps: 6 });
    await host.page.mouse.up();

    await expect.poll(() => titles(host.page)).toEqual(['ep2', 'ep3', 'ep1']);
    await expect.poll(() => titles(guest.page)).toEqual(['ep2', 'ep3', 'ep1']);

    // Esc no meio do arraste cancela: a ordem não muda
    const h2 = (await handles.nth(0).boundingBox())!;
    await host.page.mouse.move(h2.x + h2.width / 2, h2.y + h2.height / 2);
    await host.page.mouse.down();
    await host.page.mouse.move(h2.x + h2.width / 2, h2.y + 140, { steps: 6 });
    await host.page.keyboard.press('Escape');
    await host.page.mouse.up();
    await expect.poll(() => titles(host.page)).toEqual(['ep2', 'ep3', 'ep1']);

    const guestList = guest.page.getByRole('region', { name: 'Fila de vídeos' });
    await host.page.getByRole('button', { name: 'Remover da fila' }).first().click();
    await expect.poll(() => titles(guest.page)).toEqual(['ep3', 'ep1']);

    await host.context.close();
    await guest.context.close();
  });

  test('play, pause e seek do Host chegam ao espectador', async ({ browser }) => {
    const host = await newUser(browser);
    const guest = await newUser(browser);
    const code = await createRoom(host.page, 'Ana');
    await joinRoom(guest.page, code, 'Bia');
    await waitReady(host.page);
    await waitReady(guest.page);

    // play
    await togglePlay(host.page);
    await expect.poll(async () => (await state(host.page)).paused, { timeout: 15_000 }).toBe(false);
    await expect.poll(async () => (await state(guest.page)).paused, { timeout: 15_000 }).toBe(false);
    await expect.poll(async () => (await state(guest.page)).t, { timeout: 15_000 }).toBeGreaterThan(1);

    // sincronizados (a correção de drift mantém a diferença pequena)
    await expect
      .poll(async () => Math.abs((await state(host.page)).t - (await state(guest.page)).t), { timeout: 20_000 })
      .toBeLessThan(2);

    // pause
    await togglePlay(host.page);
    await expect.poll(async () => (await state(host.page)).paused).toBe(true);
    await expect.poll(async () => (await state(guest.page)).paused, { timeout: 15_000 }).toBe(true);

    // seek do Host (tecla L = +10 s) leva o espectador junto
    const before = (await state(host.page)).t;
    await host.page.keyboard.press('l');
    await expect.poll(async () => (await state(host.page)).t, { timeout: 10_000 }).toBeGreaterThan(before + 8);
    await expect
      .poll(async () => Math.abs((await state(host.page)).t - (await state(guest.page)).t), { timeout: 15_000 })
      .toBeLessThan(2);

    await host.context.close();
    await guest.context.close();
  });

  test('o espectador não controla a reprodução', async ({ browser }) => {
    const host = await newUser(browser);
    const guest = await newUser(browser);
    const code = await createRoom(host.page, 'Ana');
    await joinRoom(guest.page, code, 'Bia');
    await waitReady(guest.page);

    await togglePlay(guest.page); // tenta dar play
    await host.page.waitForTimeout(2500);
    expect((await state(host.page)).paused).toBe(true);
    expect((await state(guest.page)).paused).toBe(true);

    await host.context.close();
    await guest.context.close();
  });

  test('o aviso de pausa do Host dá espaço aos menus de legenda e áudio do espectador', async ({ browser }) => {
    const host = await newUser(browser);
    const guest = await newUser(browser);
    try {
      const code = await createRoom(host.page, 'Ana', SUBTITLES_URL);
      await joinRoom(guest.page, code, 'Bia');
      await waitReady(guest.page);
      const pauseNotice = guest.page.getByRole('status').filter({ hasText: 'Vídeo pausado por Ana' });
      await expect(pauseNotice).toBeVisible();

      await guest.page.getByRole('button', { name: 'Tela cheia (F)', exact: true }).click();
      await expect(guest.page.locator(':fullscreen #video-player-root')).toBeVisible();
      await revealRoomDock(guest.page);
      await expect(guest.page.locator('#room-dock')).toBeHidden();
      for (const [button, menu] of [['Legendas (C)', 'Legendas'], ['Faixas de áudio', 'Faixas de áudio']]) {
        const toggle = guest.page.getByRole('button', { name: button, exact: true });
        const dialog = guest.page.getByRole('dialog', { name: menu, exact: true });
        await toggle.click();
        await expect(dialog).toBeVisible();
        await expect(pauseNotice).toHaveCount(0);
        await expect(guest.page.locator('#room-dock')).toBeHidden();
        await toggle.click();
        await expect(dialog).toHaveCount(0);
        await expect(pauseNotice).toBeVisible();
      }
      expect((await state(guest.page)).paused).toBe(true);
    } finally {
      await host.context.close();
      await guest.context.close();
    }
  });

  test('expulsar tira a pessoa da sala (pode voltar) e banir expulsa na hora', async ({ browser }) => {
    const host = await newUser(browser);
    const guest = await newUser(browser);
    const code = await createRoom(host.page, 'Ana');
    await joinRoom(guest.page, code, 'Bia');

    // kick
    await openParticipants(host.page);
    await host.page.getByRole('button', { name: 'Expulsar da sala' }).click();
    await confirmRoomAction(host.page, 'Expulsar');
    await expect(guest.page).not.toHaveURL(/room=/, { timeout: 15_000 });
    await expect(guest.page.locator('video')).toHaveCount(0);

    // volta
    await joinRoom(guest.page, code, 'Bia');
    await waitReady(guest.page);

    // ban
    await openParticipants(host.page);
    await host.page.getByRole('button', { name: 'Banir da sala' }).click();
    await confirmRoomAction(host.page, 'Banir');
    await expect(guest.page).not.toHaveURL(/room=/, { timeout: 15_000 });

    // o Host vê a pessoa na lista de banidos e pode desbanir
    await openParticipants(host.page);
    await expect(host.page.getByRole('button', { name: 'Desbanir' })).toBeVisible();

    await host.context.close();
    await guest.context.close();
  });

  test('nova UI da sala: duração no cabeçalho, faixa de membros, dock e console de logs em modal', async ({ browser }) => {
    const host = await newUser(browser);
    const guest = await newUser(browser);
    const code = await createRoom(host.page, 'Ana');
    await joinRoom(guest.page, code, 'Bia');
    await waitReady(host.page);

    // Cabeçalho com duração da sala e barra lateral acoplada com as 4 abas
    await expect(host.page.getByLabel('Duração da sala')).toBeVisible();
    await expect(host.page.getByRole('tab', { name: /Pedidos/ })).toBeVisible();
    await expect(host.page.getByRole('tab', { name: /Fila/ })).toBeVisible();
    await expect(host.page.getByRole('tab', { name: /Chat/ })).toBeVisible();
    await expect(host.page.getByRole('tab', { name: /Membros/ })).toBeVisible();

    // Faixa de membros abaixo do vídeo e dock visível
    await expect(host.page.locator('#room-member-strip')).toBeVisible();
    await expect(host.page.locator('#room-member-strip')).toContainText('Ana');
    await expect(host.page.locator('#room-member-strip')).toContainText('Bia');
    await expect(host.page.locator('#room-dock')).toBeVisible();

    // Console de logs fora da página fixa, abrindo em modal pela dock
    await expect(host.page.locator('#player-console-container')).toHaveCount(0);
    await revealRoomDock(host.page);
    await expect(host.page.locator('#room-dock')).toHaveAttribute('data-live-controls-hidden', 'false');
    await host.page.locator('#btn-dock-logs').click();
    await expect(host.page.locator('#player-console-container')).toBeVisible();

    await host.context.close();
    await guest.context.close();
  });
});

test('a barra lateral libera espaço para o palco e respeita movimento reduzido', async ({ browser }) => {
  const host = await newUser(browser);
  try {
    await createRoom(host.page, 'Ana');
    const stage = host.page.locator('.room-stage-container');
    const sidebar = host.page.locator('[data-room-sidebar]:not([data-fullscreen])');
    const original = (await stage.boundingBox())!.width;
    await host.page.getByRole('button', { name: 'Recolher barra lateral' }).click();
    await expect(sidebar).toHaveAttribute('style', /width:/);
    await expect.poll(async () => (await stage.boundingBox())!.width).toBeGreaterThan(original + 250);

    await host.page.emulateMedia({ reducedMotion: 'reduce' });
    await host.page.getByRole('button', { name: 'Abrir barra lateral' }).click();
    await expect.poll(async () => Math.abs((await stage.boundingBox())!.width - original)).toBeLessThan(2);
  } finally {
    await host.context.close();
  }
});

// O ID do usuário é persistente (localStorage): quem foi banido não volta abrindo o link numa aba nova do mesmo navegador.
test('banido não consegue voltar abrindo o link de novo (nem em outra aba)', async ({ browser }) => {
  const host = await newUser(browser);
  const guest = await newUser(browser);
  const code = await createRoom(host.page, 'Ana');
  await joinRoom(guest.page, code, 'Bia');
  await openParticipants(host.page);
  await host.page.getByRole('button', { name: 'Banir da sala' }).click();
  await confirmRoomAction(host.page, 'Banir');
  await expect(guest.page).not.toHaveURL(/room=/, { timeout: 15_000 });
  const secondTab = await guest.context.newPage();
  for (const page of [guest.page, secondTab]) {
    await page.goto(`/?room=${code}`);
    await submitName(page, 'Bia');
    await expect(page.getByText('Você está banido desta sala', { exact: true })).toBeVisible();
    await expect(page.locator('video')).toHaveCount(0);
  }
  await host.context.close();
  await guest.context.close();
});

test('a mesma pessoa em duas abas aparece nas duas e o ban derruba as duas', async ({ browser }) => {
  const host = await newUser(browser);
  const guest = await newUser(browser);
  const code = await createRoom(host.page, 'Ana');
  await joinRoom(guest.page, code, 'Bia');
  const secondTab = await guest.context.newPage();
  await joinRoom(secondTab, code, 'Bia');

  await openParticipants(host.page);
  await expect(host.page.getByRole('button', { name: 'Banir da sala' })).toHaveCount(2, { timeout: 15_000 });
  await host.page.getByRole('button', { name: 'Banir da sala' }).first().click();
  await confirmRoomAction(host.page, 'Banir');

  await expect(guest.page).not.toHaveURL(/room=/, { timeout: 15_000 });
  await expect(secondTab).not.toHaveURL(/room=/, { timeout: 15_000 });
  await host.context.close();
  await guest.context.close();
});

test.describe('Player', () => {
  test('com áudio alternativo, pausar e dar play não volta ao começo do trecho', async ({ browser }) => {
    const host = await newUser(browser);
    const hls = trackHls(host.page);
    await createRoom(host.page, 'Ana');
    await waitReady(host.page);

    // troca para a segunda faixa de áudio (HLS compartilhado: o vídeo é MKV H.264 com Cues)
    await pickPortugueseAudio(host.page);
    await expect.poll(() => hls.playlist(), { timeout: 20_000 }).toMatch(/\/api\/hls\/[a-f0-9]+\/\d+\/index\.m3u8/);

    await togglePlay(host.page);
    await expect.poll(async () => (await state(host.page)).t, { timeout: 30_000 }).toBeGreaterThan(4);

    await togglePlay(host.page);
    await expect.poll(async () => (await state(host.page)).paused).toBe(true);
    const pausedAt = (await state(host.page)).t;
    await host.page.waitForTimeout(1500);
    await togglePlay(host.page);
    await expect.poll(async () => (await state(host.page)).paused, { timeout: 15_000 }).toBe(false);
    await host.page.waitForTimeout(3000);

    const after = await state(host.page);
    // antes do conserto, o play depois do pause reiniciava do 00:00 do trecho remuxado
    expect(after.t).toBeGreaterThan(pausedAt - 0.5);
    expect(after.t).toBeGreaterThan(pausedAt + 1);
    await host.context.close();
  });

  test('com áudio alternativo por HLS, o seek é rápido e o tempo é absoluto', async ({ browser }) => {
    const host = await newUser(browser);
    const hls = trackHls(host.page);
    await createRoom(host.page, 'Ana');
    await waitReady(host.page);
    await pickPortugueseAudio(host.page);
    await expect.poll(() => hls.playlist(), { timeout: 20_000 }).toMatch(/index\.m3u8/);

    await togglePlay(host.page);
    await expect.poll(async () => (await state(host.page)).t, { timeout: 30_000 }).toBeGreaterThan(3);

    // pula ~50 s à frente (muito além do que já foi baixado): com o remux isso reiniciava o FFmpeg (3–5 s)
    const before = (await state(host.page)).t;
    const t0 = Date.now();
    for (let i = 0; i < 5; i++) await host.page.keyboard.press('l'); // 5 × 10 s
    await expect
      .poll(async () => {
        const s = await state(host.page);
        return s.t > before + 45 && s.rs >= 3 && !s.paused;
      }, { timeout: 20_000, intervals: [100] })
      .toBe(true);
    const took = Date.now() - t0;
    // linha do tempo absoluta: depois do pulo o relógio do vídeo está em ~55 s, não perto de 0 (como no remux com offset)
    expect((await state(host.page)).t).toBeGreaterThan(before + 45);
    expect(took).toBeLessThan(8000);
    await host.context.close();
  });

  test('quem está na sala usa a mesma playlist: o áudio é gerado uma vez para todos', async ({ browser }) => {
    const host = await newUser(browser);
    const guest = await newUser(browser);
    const hostHls = trackHls(host.page);
    const guestHls = trackHls(guest.page);
    const code = await createRoom(host.page, 'Ana');
    await joinRoom(guest.page, code, 'Bia');
    await waitReady(host.page);
    await waitReady(guest.page);

    await pickPortugueseAudio(host.page);
    await pickPortugueseAudio(guest.page);
    await expect.poll(() => hostHls.playlist(), { timeout: 20_000 }).toMatch(/index\.m3u8/);
    await expect.poll(() => guestHls.playlist(), { timeout: 20_000 }).toMatch(/index\.m3u8/);
    expect(hostHls.playlist()).toBe(guestHls.playlist());

    // e o Host controla os dois: play chega ao convidado mesmo com cada um no seu áudio
    await togglePlay(host.page);
    await expect.poll(async () => (await state(guest.page)).paused, { timeout: 25_000 }).toBe(false);
    await host.context.close();
    await guest.context.close();
  });

  test('se o HLS não estiver disponível, o áudio alternativo cai no remux e toca do mesmo jeito', async ({ browser }) => {
    const host = await newUser(browser);
    await host.page.route('**/api/hls/start', (route) =>
      route.fulfill({ status: 501, contentType: 'application/json', body: JSON.stringify({ error: 'x', code: 'no_keyframes' }) })
    );
    await createRoom(host.page, 'Ana');
    await waitReady(host.page);
    await pickPortugueseAudio(host.page);
    await expect.poll(async () => (await state(host.page)).src, { timeout: 20_000 }).toMatch(/audio=/);
    await togglePlay(host.page);
    await expect.poll(async () => (await state(host.page)).t, { timeout: 30_000 }).toBeGreaterThan(3);
    await host.context.close();
  });

  test('o Host que recarrega a página retoma a posição da sala', async ({ browser }) => {
    const host = await newUser(browser);
    const guest = await newUser(browser);
    const code = await createRoom(host.page, 'Ana');
    await joinRoom(guest.page, code, 'Bia');
    await waitReady(host.page);

    await togglePlay(host.page);
    await host.page.keyboard.press('l'); // +10 s
    await expect.poll(async () => (await state(host.page)).t, { timeout: 20_000 }).toBeGreaterThan(12);
    await togglePlay(host.page); // pausa
    await expect.poll(async () => (await state(host.page)).paused).toBe(true);
    const pausedAt = (await state(host.page)).t;

    await host.page.reload();
    await submitName(host.page, 'Ana');
    await expect(host.page.locator('video')).toBeAttached();
    await waitReady(host.page);
    await expect.poll(async () => (await state(host.page)).t, { timeout: 20_000 }).toBeGreaterThan(pausedAt - 3);
    // a sala (e o espectador) continuam na mesma posição
    expect(Math.abs((await state(guest.page)).t - pausedAt)).toBeLessThan(3);

    await host.context.close();
    await guest.context.close();
  });
});
