// SPDX-License-Identifier: GPL-3.0-or-later
import { readShot } from './calibration.mjs';

// The editor only reads Decaid history. AutoCal owns the draft and all writes.
export function historyClient(signal) {
  async function get(path) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    const timeout = setTimeout(abort, 15000);
    signal.addEventListener('abort', abort, { once: true });
    try {
      const response = await fetch('/api/v1/shots' + path, {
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
    async list(offset, profileTitle) {
      const query = new URLSearchParams({ limit: 30, offset, order: 'desc' });
      if (profileTitle) query.set('profileTitle', profileTitle);
      const page = await get('?' + query);
      if (!Array.isArray(page.items)) throw Error('Invalid history');
      return page;
    },
    async shot(id) {
      if (!id || id === '.' || id === '..') throw Error('Invalid shot ID.');
      return readShot(await get('/' + encodeURIComponent(id)), id);
    }
  };
}
