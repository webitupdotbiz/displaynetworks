import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { join } from 'node:path';

class FakeElement {
  src = '';
  muted = false;
  videoWidth = 1920;
  videoHeight = 1080;
  style: Record<string, string> = {};
  innerHTML = '';
  error: string | null = null;
  play = jest.fn<Promise<void>, []>(() => Promise.resolve());
  pause = jest.fn();
  private listeners: Record<string, (() => void)[]> = {};

  addEventListener(type: string, listener: () => void): void {
    (this.listeners[type] ||= []).push(listener);
  }

  dispatch(type: string): void {
    this.listeners[type]?.forEach(listener => listener());
  }
}

function startPlayer(urls: string[], configure?: (fg: FakeElement) => void) {
  const fg = new FakeElement();
  const bg = new FakeElement();
  const windowEvents = new FakeElement();
  const elements: Record<string, FakeElement> = {
    fgVideo: fg,
    bgVideo: bg,
    mainContainer: new FakeElement(),
    'status-indicator': new FakeElement(),
    'status-svg': new FakeElement(),
  };
  configure?.(fg);
  const html = readFileSync(join(process.cwd(), 'client/_view/v/index.html'), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  if (!script) throw new Error('Player script not found');
  runInNewContext(script, {
    document: { getElementById: (id: string) => elements[id] },
    window: {
      location: { search: `?content=${urls.map(encodeURIComponent).join(',')}` },
      addEventListener: windowEvents.addEventListener.bind(windowEvents),
      innerWidth: 1920,
      innerHeight: 1080,
    },
    setTimeout,
    clearTimeout,
    console: { warn: jest.fn() },
  });
  return { fg, bg, windowEvents };
}

describe('video playlist recovery', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('skips a load that never settles and ignores its late rejection', async () => {
    let rejectFirst!: (error: Error) => void;
    const { fg } = startPlayer(['first.mp4', 'second.mp4'], video => {
      video.play.mockImplementationOnce(() => new Promise((_, reject) => { rejectFirst = reject; }));
    });

    await jest.advanceTimersByTimeAsync(8001);
    expect(fg.src).toBe('second.mp4');
    rejectFirst(new Error('late error'));
    await Promise.resolve();
    expect(fg.src).toBe('second.mp4');
  });

  it('skips media errors and videos that stall after starting', async () => {
    const { fg } = startPlayer(['first.mp4', 'second.mp4', 'third.mp4']);
    fg.dispatch('error');
    await jest.advanceTimersByTimeAsync(0);
    expect(fg.src).toBe('second.mp4');

    fg.dispatch('playing');
    fg.dispatch('waiting');
    await jest.advanceTimersByTimeAsync(4001);
    fg.dispatch('waiting');
    await jest.advanceTimersByTimeAsync(4000);
    expect(fg.src).toBe('third.mp4');
  });

  it('backs off when all videos fail, retries on reconnect, and does not interrupt playback', async () => {
    const { fg, windowEvents } = startPlayer(['first.mp4', 'second.mp4']);
    fg.dispatch('error');
    await jest.advanceTimersByTimeAsync(0);
    fg.dispatch('error');
    await jest.advanceTimersByTimeAsync(7999);
    expect(fg.src).toBe('second.mp4');

    windowEvents.dispatch('online');
    expect(fg.src).toBe('first.mp4');
    fg.dispatch('playing');
    windowEvents.dispatch('online');
    await jest.advanceTimersByTimeAsync(8000);
    expect(fg.src).toBe('first.mp4');
    fg.dispatch('ended');
    expect(fg.src).toBe('second.mp4');
  });

  it('retries a single unavailable video even without an online event', async () => {
    const { fg } = startPlayer(['first.mp4']);
    fg.dispatch('error');
    await jest.advanceTimersByTimeAsync(7999);
    expect(fg.play).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(fg.play).toHaveBeenCalledTimes(2);
  });

  it('keeps playing if a stall resolves before the timeout', async () => {
    const { fg } = startPlayer(['first.mp4', 'second.mp4']);
    fg.dispatch('playing');
    fg.dispatch('waiting');
    await jest.advanceTimersByTimeAsync(4000);
    fg.dispatch('playing');
    await jest.advanceTimersByTimeAsync(8000);
    expect(fg.src).toBe('first.mp4');
  });

  it('skips a playback rejection without unnecessarily muting the next video', async () => {
    const { fg } = startPlayer(['first.mp4', 'second.mp4'], video => {
      video.play.mockRejectedValueOnce(new Error('Video unavailable'));
    });
    await jest.advanceTimersByTimeAsync(1);
    expect(fg.src).toBe('second.mp4');
    expect(fg.muted).toBe(false);
  });

  it('retries autoplay muted only when permission is denied', async () => {
    const denied = new Error('Autoplay denied');
    denied.name = 'NotAllowedError';
    const { fg } = startPlayer(['first.mp4', 'second.mp4'], video => {
      video.play.mockRejectedValueOnce(denied).mockResolvedValueOnce();
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(fg.src).toBe('first.mp4');
    expect(fg.muted).toBe(true);
    expect(fg.play).toHaveBeenCalledTimes(2);
  });
});
