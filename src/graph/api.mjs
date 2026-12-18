// SPDX-License-Identifier: GPL-3.0-or-later
import { readShot } from './calibration.mjs';

// Across ports, trust the serving Streamline origin, including all paths on it.
export function isLiveSkin(current, referrer, status) {
  const port = status?.port;
  if (status?.serving !== true || !Number.isInteger(port) || port < 1 || port > 65535) return false;
  try {
    const skin = new URL(current);
    skin.port = String(port);
    const parent = new URL(referrer);
    return !parent.username && !parent.password && parent.origin === skin.origin;
  } catch { return false; }
}

// The editor only reads Decaid. AutoCal owns the draft and all writes.
export function historyClient(signal) {
  async function get(path) {
    signal.throwIfAborted();
    const controller = new AbortController();
    const abort = () => controller.abort();
    const timeout = setTimeout(abort, 15000);
    signal.addEventListener('abort', abort, { once: true });
    try {
      const response = await fetch('/api/v1' + path, {
        signal: controller.signal, cache: 'no-store', redirect: 'error'
      });
      if (!response.ok) throw Error('Could not read shot history.');
      return await response.json();
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener('abort', abort);
    }
  }
  return {
    async allowed() {
      if (window.parent === window) return true;
      try {
        if (window.parent.location.origin === location.origin) return true;
      } catch { /* Cross-origin frame. Check the serving skin port below. */ }
      const status = await get('/webui/server/status').catch(() => null);
      return isLiveSkin(location.href, document.referrer, status);
    },
    async list(offset, profileTitle) {
      const query = new URLSearchParams({ limit: 30, offset, order: 'desc' });
      if (profileTitle) query.set('profileTitle', profileTitle);
      const page = await get('/shots?' + query);
      if (!Array.isArray(page.items)) throw Error('Invalid history');
      return page;
    },
    async shot(id) {
      if (!id || id === '.' || id === '..') throw Error('Invalid shot ID.');
      return readShot(await get('/shots/' + encodeURIComponent(id)), id);
    }
  };
}
