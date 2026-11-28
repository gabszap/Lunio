import { describe, expect, it } from 'vitest';
import { parseAudioChannels, parseTracks, parseVideoLine, videoLineForLog } from '../media/tracks';

describe('parseVideoLine: lê o vídeo da saída do FFmpeg', () => {
  it('HEVC 10 bits com perfil', () => {
    expect(parseVideoLine('Stream #0:0: Video: hevc (Main 10), yuv420p10le(tv, progressive), 3840x2160 [SAR 1:1 DAR 16:9], 24 fps, 24 tbr, 1k tbn')).toEqual({
      codec: 'hevc',
      profile: 'Main 10',
      pixFmt: 'yuv420p10le',
      width: 3840,
      height: 2160,
      fps: 24,
    });
  });

  it('H.264 comum: a etiqueta do contêiner entre parênteses não vira "perfil"', () => {
    expect(parseVideoLine('Stream #0:0(eng): Video: h264 (High), yuv420p(progressive), 1920x1080 [SAR 1:1 DAR 16:9], 23.98 fps')).toMatchObject({
      codec: 'h264',
      profile: 'High',
      pixFmt: 'yuv420p',
      width: 1920,
      height: 1080,
    });
    expect(parseVideoLine('Stream #0:0: Video: h264 (avc1 / 0x31637661), yuv420p, 1280x720, 30 fps')).toMatchObject({ codec: 'h264', profile: '', width: 1280 });
  });

  it('AV1 e VP9', () => {
    // O primeiro parêntese do AV1 é o decodificador do FFmpeg, não o perfil
    expect(parseVideoLine('Stream #0:0: Video: av1 (libdav1d) (Main), yuv420p(tv), 640x360, 24 fps')).toMatchObject({ codec: 'av1', profile: 'Main', width: 640, height: 360 });
    expect(parseVideoLine('Stream #0:0: Video: av1 (libdav1d), yuv420p, 640x360, 24 fps')).toMatchObject({ codec: 'av1', profile: '' });
    expect(parseVideoLine('Stream #0:0: Video: vp9 (Profile 2), yuv420p10le(tv), 1920x1080, 24 fps')).toMatchObject({ codec: 'vp9', pixFmt: 'yuv420p10le' });
  });

  it('linha que não é de vídeo devolve null', () => {
    expect(parseVideoLine('Stream #0:1: Audio: aac (LC), 48000 Hz, stereo, fltp')).toBeNull();
  });
});

describe('parseTracks: guarda o vídeo principal', () => {
  const header = `Input #0, matroska,webm, from 'x.mkv':
  Duration: 00:24:39.50, start: 0.000000, bitrate: 6500 kb/s
`;

  it('o primeiro vídeo vale; capa (attached pic) não conta', () => {
    const out =
      header +
      `  Stream #0:0: Video: mjpeg (Baseline), yuvj420p(pc), 600x600 [SAR 1:1 DAR 1:1], 90k tbr, 90k tbn (attached pic)
  Stream #0:1(jpn): Video: hevc (Main 10), yuv420p10le(tv), 1920x1080, 23.98 fps
  Stream #0:2(jpn): Audio: aac (LC), 48000 Hz, stereo, fltp
`;
    const result = parseTracks(out, 'https://exemplo.test/x.mkv', 'https://exemplo.test/x.mkv');
    expect(result.video).toMatchObject({ codec: 'hevc', pixFmt: 'yuv420p10le', width: 1920, height: 1080 });
  });

  it('arquivo sem vídeo: null', () => {
    const result = parseTracks(header + '  Stream #0:0: Audio: mp3, 44100 Hz, stereo, fltp\n', 'https://exemplo.test/a.mp3', 'https://exemplo.test/a.mp3');
    expect(result.video).toBeNull();
  });
});

describe('videoLineForLog: a linha do vídeo para o journal', () => {
  it('devolve a primeira linha de vídeo de verdade, sem capa e sem URL', () => {
    const out = [
      "Input #0, matroska,webm, from 'https://cdn.exemplo.test/video.mkv?token=SEGREDO':",
      '  Stream #0:0: Video: mjpeg (Baseline), yuvj420p(pc), 600x600, 90k tbr (attached pic)',
      '  Stream #0:1(jpn): Video: hevc (Main 10), yuv420p10le(tv), 1920x1080, 23.98 fps, 23.98 tbr, 1k tbn',
      '  Stream #0:2(jpn): Audio: aac (LC), 48000 Hz, stereo, fltp',
    ].join('\n');
    const line = videoLineForLog(out)!;
    expect(line).toBe('Stream #0:1(jpn): Video: hevc (Main 10), yuv420p10le(tv), 1920x1080, 23.98 fps, 23.98 tbr, 1k tbn');
    expect(line).not.toContain('SEGREDO');
  });

  it('troca URL que aparecer na linha e limita o tamanho; sem vídeo, null', () => {
    const noisy = 'Stream #0:0: Video: h264 (High), yuv420p, 1280x720, handler_name https://x.test/a?t=abc ' + 'z'.repeat(400);
    const line = videoLineForLog(noisy)!;
    expect(line).toContain('[url]');
    expect(line.length).toBeLessThanOrEqual(300);
    expect(videoLineForLog('Stream #0:0: Audio: mp3, 44100 Hz')).toBeNull();
  });
});

describe('parseAudioChannels e detalhes de áudio/legenda em parseTracks', () => {
  it('extrai layout de canais da linha do FFmpeg', () => {
    expect(parseAudioChannels('Stream #0:1(eng): Audio: eac3, 48000 Hz, stereo, fltp, 256 kb/s')).toBe('2.0');
    expect(parseAudioChannels('Stream #0:1(eng): Audio: ac3, 48000 Hz, 5.1(side), fltp, 640 kb/s')).toBe('5.1');
    expect(parseAudioChannels('Stream #0:1(jpn): Audio: truehd, 48000 Hz, 7.1, s32')).toBe('7.1');
    expect(parseAudioChannels('Stream #0:1(jpn): Audio: aac, 48000 Hz, mono, fltp')).toBe('1.0');
    expect(parseAudioChannels('Stream #0:1(jpn): Audio: flac, 48000 Hz, 6 channels, s16')).toBe('5.1');
  });

  it('desambigua múltiplas legendas do mesmo idioma preservando o título original e numerando só empates', () => {
    const out = [
      "Input #0, matroska,webm, from 'ep1.mkv':",
      '  Stream #0:0: Video: hevc (Main), yuv420p, 1920x1080',
      '  Stream #0:1(eng): Audio: eac3, 48000 Hz, stereo, fltp (default)',
      '    Metadata:',
      '      title           : English Dub',
      '  Stream #0:2(jpn): Audio: eac3, 48000 Hz, 5.1(side), fltp',
      '    Metadata:',
      '      title           : Japanese',
      '  Stream #0:3(eng): Subtitle: ass (default)',
      '    Metadata:',
      '      title           : Some-Stuffs [Honorifics]',
      '  Stream #0:4(eng): Subtitle: ass',
      '    Metadata:',
      '      title           : Localized',
      '  Stream #0:5(eng): Subtitle: ass',
      '  Stream #0:6(eng): Subtitle: ass',
      '  Stream #0:7(eng): Subtitle: ass (forced)',
    ].join('\n');

    const res = parseTracks(out, 'https://exemplo.test/ep1.mkv', 'https://exemplo.test/ep1.mkv');
    expect(res.audios.map((a) => ({ title: a.title, channels: a.channels, isDefault: a.isDefault }))).toEqual([
      { title: '🇺🇸 Inglês · English Dub', channels: '2.0', isDefault: true },
      { title: '🇯🇵 Japonês', channels: '5.1', isDefault: false },
    ]);
    expect(res.subtitles.map((s) => s.title)).toEqual([
      '🇺🇸 Inglês · Some-Stuffs [Honorifics] [Completo]',
      '🇺🇸 Inglês · Localized [Completo]',
      '🇺🇸 Inglês [Completo] #1',
      '🇺🇸 Inglês [Completo] #2',
      '🇺🇸 Inglês [Forced]',
    ]);
  });

  it('extrai bitrates de vídeo, áudio (linha e tag BPS) e bitrate geral do arquivo', () => {
    const out = [
      "Input #0, matroska,webm, from 'ep1.mkv':",
      '  Duration: 00:23:44.10, start: 0.000000, bitrate: 4820 kb/s',
      '  Stream #0:0: Video: hevc (Main 10), yuv420p10le(tv), 1920x1080, 23.98 fps (default)',
      '    Metadata:',
      '      BPS-eng         : 3900000',
      '  Stream #0:1(eng): Audio: eac3, 48000 Hz, 5.1(side), fltp, 640 kb/s (default)',
      '  Stream #0:2(jpn): Audio: dts (DTS-HD MA), 48000 Hz, 5.1(side), s24',
      '    Metadata:',
      '      BPS             : 1536000',
    ].join('\n');

    const res = parseTracks(out, 'https://exemplo.test/ep1.mkv', 'https://exemplo.test/ep1.mkv');
    expect(res.bitrateKbps).toBe(4820);
    expect(res.video).toMatchObject({ codec: 'hevc', fps: 23.98, bitrateKbps: 3900 });
    expect(res.audios[0].bitrateKbps).toBe(640);
    expect(res.audios[1].bitrateKbps).toBe(1536);
  });

  it('desambigua faixas de áudio duplicadas com mesmo título genérico e isola metadados de streams Data', () => {
    const out = [
      "Input #0, matroska,webm, from 'ep2.mkv':",
      '  Stream #0:0: Video: h264 (High), yuv420p, 1920x1080, 23.98 fps',
      '  Stream #0:1(eng): Audio: eac3, 48000 Hz, stereo, fltp (default)',
      '    Metadata:',
      '      title           : Stereo',
      '  Stream #0:2(eng): Audio: ac3, 48000 Hz, stereo, fltp',
      '    Metadata:',
      '      title           : Stereo',
      '  Stream #0:3(jpn): Audio: aac, 48000 Hz, stereo, fltp',
      '  Stream #0:4(jpn): Audio: flac, 48000 Hz, stereo, s16',
      '  Stream #0:5: Data: none',
      '    Metadata:',
      '      title           : Timecode Track',
      '      BPS             : 9999999',
    ].join('\n');

    const res = parseTracks(out, 'https://exemplo.test/ep2.mkv', 'https://exemplo.test/ep2.mkv');
    expect(res.audios.map((a) => a.title)).toEqual([
      '🇺🇸 Inglês (Stereo) #1',
      '🇺🇸 Inglês (Stereo) #2',
      '🇯🇵 Japonês #1',
      '🇯🇵 Japonês #2',
    ]);
    // Metadados do stream Data não vazam para a faixa de áudio anterior nem para o título global do vídeo
    expect(res.audios[3].rawTitle).toBe('');
    expect(res.audios[3].bitrateKbps).toBeUndefined();
    expect(res.rawTitle).toBe('ep2.mkv');
  });
});
