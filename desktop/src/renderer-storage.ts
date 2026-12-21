import { WebContentsView, type Session } from 'electron';
import { on } from 'node:events';
import { Worker } from 'node:worker_threads';

// Keep LevelDB scanning, merging and serialization off Electron's event loop.
// Only the session owner loads sandboxed, preload-free storage documents.
// They never contact the process listening on an old port.
export async function migrateRendererStorage(session: Session, url: string, hadStorage: boolean, preferred: number) {
  const profile = session.storagePath;
  const { protocol, hostname, port } = new URL(url);
  if (!profile || protocol !== 'http:' || hostname !== '127.0.0.1' || !port) return;
  const entry = import.meta.url.endsWith('.ts') ? './renderer-storage-worker.ts' : './renderer-storage-worker.cjs';
  const worker = new Worker(new URL(entry, import.meta.url), { workerData: { profile, port, hadStorage, preferred } });
  let view: WebContentsView | undefined;
  try {
    for await (const [request] of on(worker, 'message', { close: ['exit'] })) {
      if (request === null) return;
      const origin = 'http://127.0.0.1:' + request.port;
      if (!request.script) {
        await session.clearStorageData({ origin, storages: ['localstorage'] });
        worker.postMessage(null);
        continue;
      }
      view ??= new WebContentsView({ webPreferences: { session, sandbox: true, nodeIntegration: false, backgroundThrottling: false } });
      const page = view.webContents;
      await page.loadURL('data:text/html,<html></html>', { baseURLForDataURL: origin + '/' });
      if (await page.executeJavaScript('origin') !== origin) throw new Error('Unexpected storage origin');
      const result = await page.executeJavaScript(request.script);
      if (request.flush) session.flushStorageData();
      worker.postMessage(result);
    }
    throw new Error('Storage worker exited early');
  } finally {
    view?.webContents.close();
    await worker.terminate();
  }
}
