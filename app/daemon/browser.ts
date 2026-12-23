import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { scrubbedVerifyEnv } from './core.ts';

const CHROME_PATHS = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
];
const CHROME_NAMES = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge'];
const STARTUP_MS = 20000;
const LOAD_MS = 20000;
const SETTLE_MS = 1200;
const COMMAND_MS = 30000;
const MAX_HEIGHT = 2400;

export interface Device {
  name: string;
  width: number;
  height: number;
  scale: number;
  mobile: boolean;
}

export const DEVICES: readonly Device[] = [
  { name: 'phone', width: 390, height: 844, scale: 2, mobile: true },
  { name: 'desktop', width: 1280, height: 800, scale: 1, mobile: false },
];

export interface Browser {
  capture(url: string, device: Device): Promise<Buffer>;
  close(): Promise<void>;
}

export function findChrome(env: Record<string, string | undefined> = process.env): string | null {
  const configured = env['FACTORY_CHROME_PATH'];
  if (configured) return fs.existsSync(configured) ? configured : null;
  const named = (env['PATH'] ?? '').split(path.delimiter).filter(Boolean).flatMap((dir) => CHROME_NAMES.map((name) => path.join(dir, name)));
  return [...CHROME_PATHS, ...named].find((file) => fs.existsSync(file)) ?? null;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function stopProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const signal = (name: NodeJS.Signals): void => {
    try {
      process.kill(-(child.pid as number), name);
    } catch {
      child.kill(name);
    }
  };
  signal('SIGTERM');
  if (await Promise.race([exited.then(() => true), sleep(3000).then(() => false)])) return;
  signal('SIGKILL');
  await Promise.race([exited, sleep(3000)]);
}

async function debuggerUrl(profile: string, child: ChildProcess): Promise<string> {
  const deadline = Date.now() + STARTUP_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error('browser exited early');
    try {
      const [port, route] = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf-8').trim().split('\n');
      if (port && route) return `ws://127.0.0.1:${port}${route}`;
    } catch {}
    await sleep(100);
  }
  throw new Error('browser did not start');
}

export async function launchBrowser(bin: string): Promise<Browser> {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-browser-'));
  const child = spawn(
    bin,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--hide-scrollbars',
      '--mute-audio',
      ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []),
      'about:blank',
    ],
    { detached: true, stdio: 'ignore', env: scrubbedVerifyEnv() },
  );
  child.on('error', () => {});
  const cleanUp = async (): Promise<void> => {
    await stopProcess(child);
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };
  let socket: WebSocket;
  try {
    socket = new WebSocket(await debuggerUrl(profile, child));
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve(), { once: true });
      socket.addEventListener('error', () => reject(new Error('browser connection failed')), { once: true });
    });
  } catch (err) {
    await cleanUp();
    throw err;
  }
  let nextId = 1;
  const waiting = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (err: Error) => void }>();
  const listeners = new Set<(method: string, sessionId: string) => void>();
  socket.addEventListener('message', (event) => {
    const data = JSON.parse(String(event.data)) as {
      id?: number;
      method?: string;
      sessionId?: string;
      result?: Record<string, unknown>;
      error?: { message: string };
    };
    if (data.id === undefined) {
      for (const listener of listeners) listener(data.method ?? '', data.sessionId ?? '');
      return;
    }
    const pending = waiting.get(data.id);
    waiting.delete(data.id);
    if (data.error) pending?.reject(new Error(data.error.message));
    else pending?.resolve(data.result ?? {});
  });
  socket.addEventListener('close', () => {
    for (const pending of waiting.values()) pending.reject(new Error('browser closed'));
    waiting.clear();
  });
  const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      const id = nextId;
      nextId += 1;
      const timer = setTimeout(() => {
        waiting.delete(id);
        reject(new Error(`${method} timed out`));
      }, COMMAND_MS);
      const finish = <T>(done: (value: T) => void) => (value: T): void => {
        clearTimeout(timer);
        done(value);
      };
      waiting.set(id, { resolve: finish(resolve), reject: finish(reject) });
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  return {
    async capture(url, device) {
      const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
      try {
        const attached = await send('Target.attachToTarget', { targetId, flatten: true });
        const sessionId = attached['sessionId'] as string;
        await send('Page.enable', {}, sessionId);
        await send('Emulation.setDeviceMetricsOverride', { width: device.width, height: device.height, deviceScaleFactor: device.scale, mobile: device.mobile }, sessionId);
        await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] }, sessionId);
        let listener: ((method: string, from: string) => void) | null = null;
        const loaded = new Promise<void>((resolve) => {
          listener = (method, from) => {
            if (method === 'Page.loadEventFired' && from === sessionId) resolve();
          };
          listeners.add(listener);
        });
        try {
          const navigation = await send('Page.navigate', { url }, sessionId);
          if (navigation['errorText']) throw new Error(`page did not open: ${String(navigation['errorText'])}`);
          await Promise.race([loaded, sleep(LOAD_MS)]);
        } finally {
          if (listener) listeners.delete(listener);
        }
        await sleep(SETTLE_MS);
        const metrics = await send('Page.getLayoutMetrics', {}, sessionId);
        const content = metrics['cssContentSize'] as { height: number } | undefined;
        const height = Math.min(MAX_HEIGHT, Math.max(device.height, Math.ceil(content?.height ?? 0)));
        const shot = await send(
          'Page.captureScreenshot',
          { format: 'webp', quality: 80, captureBeyondViewport: true, clip: { x: 0, y: 0, width: device.width, height, scale: 1 } },
          sessionId,
        );
        return Buffer.from(shot['data'] as string, 'base64');
      } finally {
        await send('Target.closeTarget', { targetId }).catch(() => {});
      }
    },
    async close() {
      socket.close();
      await cleanUp();
    },
  };
}
