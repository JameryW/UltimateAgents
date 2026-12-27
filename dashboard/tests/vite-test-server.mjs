/**
 * Isolated Vite SSR server for node:test files.
 *
 * Tests only need module transformation, not a browser dev server. Leaving HMR
 * enabled makes every parallel test server compete for port 24678; running the
 * dependency optimizer at the same time as the developer's `vite` process can
 * also leave a worker waiting indefinitely. Normalize both off here.
 */
import { createServer as createViteServer } from "vite";
import os from "node:os";
import path from "node:path";

export function createServer(options = {}) {
  return createViteServer({
    ...options,
    appType: options.appType ?? "custom",
    // Never share the dev server's node_modules/.vite cache: when source files
    // change the running `vite` process re-optimizes while tests read the same
    // metadata, which can leave either optimizer waiting indefinitely.
    cacheDir:
      options.cacheDir ?? path.join(os.tmpdir(), `uc-dashboard-vite-test-${process.pid}`),
    server: {
      ...(options.server ?? {}),
      middlewareMode: true,
      hmr: false,
    },
    optimizeDeps: {
      noDiscovery: true,
      include: [],
      ...(options.optimizeDeps ?? {}),
    },
  });
}
