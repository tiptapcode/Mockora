import { app, BrowserWindow, shell } from 'electron';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const API_PORT = Number(process.env.MOCKORA_API_PORT || 4000);
const WEB_PORT = Number(process.env.MOCKORA_WEB_PORT || 3000);

let mainWindow: BrowserWindow | null = null;
const children: ChildProcess[] = [];

function isPackaged() {
  return app.isPackaged;
}

/** Repo root in dev; resources path when packaged. */
function resourcesRoot() {
  if (isPackaged()) {
    return process.resourcesPath;
  }
  return path.resolve(__dirname, '../../..');
}

function dataDir() {
  return path.join(app.getPath('userData'), 'data');
}

function waitForUrl(url: string, timeoutMs = 60_000): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      const req = http.get(url, (res) => {
        res.resume();
        if (res.statusCode && res.statusCode < 500) {
          resolve();
          return;
        }
        retry();
      });
      req.on('error', retry);
    };
    const retry = () => {
      if (Date.now() - start > timeoutMs) {
        reject(new Error(`Timed out waiting for ${url}`));
        return;
      }
      setTimeout(tick, 400);
    };
    tick();
  });
}

function spawnNode(script: string, env: NodeJS.ProcessEnv, cwd: string) {
  // Reuse Electron binary as Node when packaged
  const bin = process.execPath;
  const child = spawn(bin, [script], {
    cwd,
    env: {
      ...env,
      ELECTRON_RUN_AS_NODE: '1'
    },
    stdio: 'inherit'
  });
  children.push(child);
  child.on('exit', (code, signal) => {
    console.error(`[mockora] child exited ${script} code=${code} signal=${signal}`);
  });
  return child;
}

function resolveApiEntry(root: string) {
  const candidates = [
    path.join(root, 'api', 'dist', 'index.js'),
    path.join(root, 'apps', 'api', 'dist', 'index.js')
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error(`API entry not found under ${root}`);
}

function resolveWebEntry(root: string) {
  const candidates = [
    path.join(root, 'web', 'apps', 'web', 'server.js'),
    path.join(root, 'web', 'server.js'),
    path.join(root, 'apps', 'web', '.next', 'standalone', 'apps', 'web', 'server.js'),
    path.join(root, 'apps', 'web', '.next', 'standalone', 'server.js')
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

async function startBackend() {
  fs.mkdirSync(dataDir(), { recursive: true });

  // Dev (`npm run dev:desktop`): api + web are started by concurrently.
  // Only spawn bundled processes when packaged.
  if (!isPackaged()) {
    await waitForUrl(`http://127.0.0.1:${API_PORT}/api/health`);
    await waitForUrl(`http://127.0.0.1:${WEB_PORT}`);
    return `http://127.0.0.1:${WEB_PORT}`;
  }

  const root = resourcesRoot();
  const commonEnv: NodeJS.ProcessEnv = {
    ...process.env,
    MOCKORA_MODE: 'desktop',
    MOCKORA_DATA_DIR: dataDir(),
    // MCP M6: a new install (app version) rotates the local MCP token file
    MOCKORA_APP_VERSION: app.getVersion(),
    MOCKORA_PUBLIC_HOST: '127.0.0.1',
    // Force local plane — never use server DB/cache in desktop
    DATABASE_URL: '',
    REDIS_URL: ''
  };

  const apiEntry = resolveApiEntry(root);
  spawnNode(
    apiEntry,
    {
      ...commonEnv,
      PORT: String(API_PORT),
      NODE_ENV: 'production'
    },
    path.dirname(apiEntry)
  );

  await waitForUrl(`http://127.0.0.1:${API_PORT}/api/health`);

  const webEntry = resolveWebEntry(root);
  if (webEntry) {
    const webCwd = path.dirname(webEntry);
    spawnNode(
      webEntry,
      {
        ...commonEnv,
        PORT: String(WEB_PORT),
        HOSTNAME: '127.0.0.1',
        MOCKORA_API_URL: `http://127.0.0.1:${API_PORT}`,
        NODE_ENV: 'production'
      },
      webCwd
    );
    await waitForUrl(`http://127.0.0.1:${WEB_PORT}`);
    return `http://127.0.0.1:${WEB_PORT}`;
  }

  return `http://127.0.0.1:${API_PORT}/api/health`;
}

async function createWindow(startUrl: string) {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1024,
    minHeight: 700,
    title: 'Mockora',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: 'deny' };
  });

  await mainWindow.loadURL(startUrl);
}

function stopChildren() {
  for (const child of children) {
    if (!child.killed) child.kill('SIGTERM');
  }
}

app.whenReady().then(async () => {
  try {
    const url = await startBackend();
    await createWindow(url);
  } catch (err) {
    console.error(err);
    app.quit();
  }
});

app.on('window-all-closed', () => {
  stopChildren();
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  stopChildren();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    void startBackend().then(createWindow);
  }
});
