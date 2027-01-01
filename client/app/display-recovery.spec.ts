import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';

type Listener = (event: { target?: Frame; data?: string }) => void;

class Frame {
  constructor(readonly id: string) {}
  src = '';
  private classes = new Set<string>();
  classList = {
    add: (name: string) => this.classes.add(name),
    remove: (name: string) => this.classes.delete(name),
    contains: (name: string) => this.classes.has(name),
  };
  private listeners: Record<string, Listener> = {};
  addEventListener(type: string, listener: Listener): void { this.listeners[type] = listener; }
  load(): void { this.listeners['load']?.({ target: this }); }
}

class Socket {
  static OPEN = 1;
  static CONNECTING = 0;
  static instances: Socket[] = [];
  readyState = Socket.CONNECTING;
  private listeners: Record<string, Listener> = {};
  constructor(readonly url: string) { Socket.instances.push(this); }
  addEventListener(type: string, listener: Listener): void { this.listeners[type] = listener; }
  send(): void {}
  open(): void { this.readyState = Socket.OPEN; this.listeners['open']?.({}); }
  close(): void { this.readyState = 3; this.listeners['close']?.({}); }
  update(value: string): void {
    this.listeners['message']?.({ data: JSON.stringify({ type: 'channel-update', value }) });
  }
}

const directLocation = { origin: 'https://example.test', search: '?name=screen', pathname: '/' };

function startDisplay(location = directLocation) {
  Socket.instances = [];
  const one = new Frame('iframe-one');
  const two = new Frame('iframe-two');
  let start: (() => void) | undefined;
  const html = readFileSync(join(process.cwd(), 'client/_view/index.html'), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  if (!script) throw new Error('Display script not found');
  runInNewContext(script, {
    document: { getElementById: (id: string) => id === 'iframe-one' ? one : two },
    window: {
      location,
      addEventListener: (_type: string, listener: () => void) => { start = listener; },
    },
    WebSocket: Socket,
    setTimeout,
    clearTimeout,
    console: { warn: jest.fn(), error: jest.fn() },
    Intl,
    URL,
  });
  if (!start) throw new Error('Display load handler not found');
  start();
  return { one, two };
}

describe('display reconnection', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('connects the socket directly but loads frames through the proxy', () => {
    const { one, two } = startDisplay(
      { origin: 'http://127.0.0.1', search: '', pathname: '/p/https/example.test/screen' });
    const socket = Socket.instances[0];
    expect(socket.url).toBe('wss://example.test/_ws/channel/screen');
    expect(one.src).toBe('http://127.0.0.1/p/https/example.test/_view/loading.html');
    socket.open();
    socket.update('/v/video');
    expect(two.src).toBe('http://127.0.0.1/p/https/example.test/v/video');
    two.load();
    jest.advanceTimersByTime(1300);
    expect(one.src).toBe('http://127.0.0.1/p/https/example.test/_view/clear.html');
  });

  it('retries a channel frame that times out', () => {
    const { one, two } = startDisplay();
    const socket = Socket.instances[0];
    socket.open();
    socket.update('https://content.test/video');
    expect(two.src).toBe('https://content.test/video');
    jest.advanceTimersByTime(10000);
    expect(one.src).toBe('/_view/loading.html');
    expect(two.src).toBe('https://content.test/video');
    two.load();
    jest.advanceTimersByTime(10000);
    expect(two.classList.contains('active')).toBe(true);
    expect(one.src).toBe('/_view/clear.html');
  });

  it('reloads unchanged content once when the channel reconnects', () => {
    const { one, two } = startDisplay();
    const socket = Socket.instances[0];
    socket.open();
    socket.update('https://content.test/video');
    two.load();
    socket.close();
    jest.advanceTimersByTime(1500);
    const reconnected = Socket.instances[1];
    reconnected.open();
    reconnected.update('https://content.test/video');
    expect(one.src).toBe('https://content.test/video');
    one.load();
    reconnected.update('https://content.test/video');
    jest.advanceTimersByTime(1300);
    expect(one.src).toBe('https://content.test/video');
    expect(one.classList.contains('active')).toBe(true);
  });

  it('keeps the active frame visible if a new update arrives during loading', () => {
    const { one, two } = startDisplay();
    const socket = Socket.instances[0];
    socket.open();
    socket.update('https://content.test/first');
    socket.update('https://content.test/second');
    expect(one.src).toBe('/_view/loading.html');
    expect(two.src).toBe('https://content.test/second');
    two.load();
    jest.advanceTimersByTime(10000);
    expect(two.classList.contains('active')).toBe(true);
  });
});
