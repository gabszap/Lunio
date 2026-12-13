import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AudioBoostManager } from './audioBoost';

describe('AudioBoostManager', () => {
  let resumeMock: ReturnType<typeof vi.fn>;
  let setGainMock: ReturnType<typeof vi.fn<(value: number, time: number) => void>>;
  let setDelayMock: ReturnType<typeof vi.fn>;
  let fakeCtxState: 'suspended' | 'running';
  let destination: object;
  let output: { gain: { value: number }; connect: ReturnType<typeof vi.fn> } | undefined;
  let connectCompressor: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      clear: () => store.clear(),
    });
    fakeCtxState = 'suspended';
    resumeMock = vi.fn().mockImplementation(async () => {
      fakeCtxState = 'running';
    });
    setGainMock = vi.fn<(value: number, time: number) => void>();
    setDelayMock = vi.fn();
    destination = {};
    output = undefined;
    connectCompressor = vi.fn();

    class FakeAudioContext {
      currentTime = 0;
      destination = destination;
      get state() {
        return fakeCtxState;
      }
      resume = resumeMock;
      suspend = vi.fn().mockResolvedValue(undefined);
      createMediaElementSource = vi.fn(() => ({ connect: vi.fn() }));
      createGain = vi.fn(() => {
        const gain = {
          value: 1,
          cancelScheduledValues: vi.fn(),
          setValueAtTime: vi.fn((value: number, time: number) => {
            gain.value = value;
            setGainMock(value, time);
          }),
        };
        output = { connect: vi.fn(), gain };
        return output;
      });
      createDelay = vi.fn(() => ({
        connect: vi.fn(),
        delayTime: { value: 0, cancelScheduledValues: vi.fn(), setValueAtTime: setDelayMock },
      }));
      createDynamicsCompressor = vi.fn(() => ({
        connect: connectCompressor,
        threshold: { setValueAtTime: vi.fn() },
        knee: { setValueAtTime: vi.fn() },
        ratio: { setValueAtTime: vi.fn() },
        attack: { setValueAtTime: vi.fn() },
        release: { setValueAtTime: vi.fn() },
      }));
    }

    vi.stubGlobal('window', { AudioContext: FakeAudioContext });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('aplica volume boost e atraso de áudio e retoma AudioContext suspenso quando vídeo já está tocando', () => {
    const mgr = new AudioBoostManager();
    const fakeVideo = {
      paused: false,
      addEventListener: vi.fn(),
    } as unknown as HTMLMediaElement;

    mgr.attachToElement(fakeVideo);
    mgr.setBoost(175);
    expect(mgr.getBoost()).toBe(175);
    expect(setGainMock).toHaveBeenCalledWith(1.75, 0);
    expect(resumeMock).toHaveBeenCalled();

    mgr.setAudioDelay(0.25);
    expect(mgr.getAudioDelay()).toBe(0.25);
    expect(setDelayMock).toHaveBeenCalledWith(0.25, 0);
  });

  it('silencia a saída após o atraso e o compressor sem esvaziar o buffer ao focar a live', () => {
    const mgr = new AudioBoostManager();
    const video = Object.assign(new EventTarget(), { paused: false }) as unknown as HTMLMediaElement;
    mgr.setBoost(175);
    mgr.setAudioDelay(4);
    mgr.attachToElement(video);

    expect(connectCompressor).toHaveBeenCalledWith(output);
    expect(output?.connect).toHaveBeenCalledWith(destination);
    setDelayMock.mockClear();
    mgr.setOutputMuted(true);
    expect(output?.gain.value).toBe(0);
    expect(fakeCtxState).toBe('running');
    expect(setDelayMock).not.toHaveBeenCalled();

    mgr.setBoost(180);
    video.dispatchEvent(new Event('play'));
    expect(output?.gain.value).toBe(0);

    mgr.setOutputMuted(false);
    expect(output?.gain.value).toBe(1);
    expect(mgr.getBoost()).toBe(180);
    expect(mgr.getAudioDelay()).toBe(4);

    mgr.setOutputMuted(true);
    mgr.attachToElement(Object.assign(new EventTarget(), { paused: false }) as unknown as HTMLMediaElement);
    expect(output?.gain.value).toBe(0);
  });
});
