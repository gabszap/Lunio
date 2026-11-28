import { describe, expect, it } from 'vitest';
import { audioCodecLabel, checkAudioSupport, normalizeAudioCodec } from './audioSupport';

const chromeEnv = {
  canPlayType: (ct: string) => {
    if (ct.includes('ac-3') || ct.includes('ec-3') || ct.includes('alac')) return '';
    return 'probably';
  },
};

const safariEnv = {
  canPlayType: (ct: string) => (ct.includes('vorbis') ? '' : 'probably'),
};

describe('audioSupport', () => {
  it('normaliza strings de codec vindas do FFmpeg', () => {
    expect(normalizeAudioCodec('ac3 (ac-3 / 0x332D6361)')).toBe('ac3');
    expect(normalizeAudioCodec('eac3 (ec-3 / 0x332D6365)')).toBe('eac3');
    expect(normalizeAudioCodec('dts (DTS-HD MA)')).toBe('dts');
    expect(normalizeAudioCodec('aac (LC)')).toBe('aac');
    expect(normalizeAudioCodec('  OPUS ')).toBe('opus');
    expect(normalizeAudioCodec('')).toBe('');
    expect(normalizeAudioCodec(undefined)).toBe('');
  });

  it('devolve rótulos amigáveis para codecs conhecidos', () => {
    expect(audioCodecLabel('ac3')).toBe('Dolby Digital (AC-3)');
    expect(audioCodecLabel('eac3 (ec-3 / 0x332D6365)')).toBe('Dolby Digital Plus (E-AC-3)');
    expect(audioCodecLabel('dts (DTS)')).toBe('DTS');
    expect(audioCodecLabel('truehd')).toBe('Dolby TrueHD');
    expect(audioCodecLabel('aac (LC)')).toBe('AAC');
  });

  it('marca Dolby Digital (AC-3 / E-AC-3) como incompatível no Chrome e compatível no Safari', () => {
    expect(checkAudioSupport('ac3', chromeEnv)).toEqual({
      codec: 'ac3',
      label: 'Dolby Digital (AC-3)',
      supported: false,
    });
    expect(checkAudioSupport('eac3 (ec-3 / 0x332D6365)', chromeEnv).supported).toBe(false);
    expect(checkAudioSupport('ac3', safariEnv).supported).toBe(true);
    expect(checkAudioSupport('eac3', safariEnv).supported).toBe(true);
  });

  it('marca DTS, TrueHD, MLP e WMA como sempre incompatíveis', () => {
    for (const raw of ['dts (DTS-HD MA)', 'dca', 'truehd', 'mlp', 'ac4', 'pcm_bluray', 'wmav2']) {
      expect(checkAudioSupport(raw, safariEnv).supported).toBe(false);
    }
  });

  it('mantém AAC, Opus, MP3, Vorbis e FLAC como compatíveis no Chrome', () => {
    for (const raw of ['aac (LC)', 'opus', 'mp3', 'vorbis', 'flac']) {
      expect(checkAudioSupport(raw, chromeEnv).supported).toBe(true);
    }
  });

  it('não força conversão para codec desconhecido ou ausente', () => {
    expect(checkAudioSupport('', chromeEnv).supported).toBeNull();
    expect(checkAudioSupport(undefined, chromeEnv).supported).toBeNull();
    expect(checkAudioSupport('exotic_codec', chromeEnv).supported).toBeNull();
  });
});
