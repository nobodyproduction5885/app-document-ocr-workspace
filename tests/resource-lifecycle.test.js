import test from 'node:test';
import assert from 'node:assert/strict';

import { createBrowserOcrSession } from '../web/core/ocr.js';
import { renderPdfPages } from '../web/core/pdf.js';
import { memoizeRetryable } from '../web/core/runtime.js';

test('failed runtime initialization is removed from the memoization cache and can be retried', async () => {
  const key = `runtime-test-${Date.now()}-${Math.random()}`;
  let calls = 0;
  await assert.rejects(
    memoizeRetryable(key, async () => {
      calls += 1;
      throw new Error('first load failed');
    }),
    /first load failed/
  );
  const value = await memoizeRetryable(key, async () => {
    calls += 1;
    return 'ready';
  });
  const cached = await memoizeRetryable(key, async () => {
    calls += 1;
    return 'unexpected';
  });
  assert.equal(value, 'ready');
  assert.equal(cached, 'ready');
  assert.equal(calls, 2);
});

test('browser OCR worker is terminated when session initialization fails', async () => {
  let terminated = 0;
  const worker = {
    async setParameters() { throw new Error('parameter failure'); },
    async terminate() { terminated += 1; }
  };
  const tesseractLoader = async () => ({
    OEM: { LSTM_ONLY: 1 },
    async createWorker() { return worker; }
  });
  await assert.rejects(
    createBrowserOcrSession({ languages: ['eng'], psm: '3', tesseractLoader }),
    /parameter failure/
  );
  assert.equal(terminated, 1);
});

test('browser OCR session termination is idempotent', async () => {
  let terminated = 0;
  const worker = {
    async setParameters() {},
    async recognize() { return { data: { text: '', blocks: [] } }; },
    async terminate() { terminated += 1; }
  };
  const session = await createBrowserOcrSession({
    languages: ['eng'],
    psm: '3',
    tesseractLoader: async () => ({ OEM: { LSTM_ONLY: 1 }, async createWorker() { return worker; } })
  });
  await session.terminate();
  await session.terminate();
  assert.equal(terminated, 1);
  await assert.rejects(session.recognize('data:image/png;base64,AA==', 1, 1), /already been terminated/);
});

test('PDF rendering releases every page and destroys the document', async () => {
  let pageCleanup = 0;
  let documentDestroy = 0;
  const canvases = [];
  const page = {
    getViewport: ({ scale }) => ({ width: 100 * scale, height: 150 * scale }),
    render: () => ({ promise: Promise.resolve() }),
    cleanup: () => { pageCleanup += 1; }
  };
  const document = {
    numPages: 2,
    getPage: async () => page,
    destroy: async () => { documentDestroy += 1; }
  };
  const delivered = [];
  const result = await renderPdfPages(
    { name: 'fixture.pdf', arrayBuffer: async () => new ArrayBuffer(8) },
    {
      scale: 2,
      maxPages: 50,
      pdfLoader: async () => ({ getDocument: () => ({ promise: Promise.resolve(document) }) }),
      canvasFactory: (width, height) => {
        const canvas = {
          width,
          height,
          getContext: () => ({}),
          toDataURL: () => 'data:image/jpeg;base64,AA=='
        };
        canvases.push(canvas);
        return canvas;
      },
      onPage: async (renderedPage) => { delivered.push(renderedPage.pageNumber); }
    }
  );
  assert.equal(result.pages.length, 2);
  assert.deepEqual(delivered, [1, 2]);
  assert.equal(pageCleanup, 2);
  assert.equal(documentDestroy, 1);
  assert.ok(canvases.every((canvas) => canvas.width === 0 && canvas.height === 0));
});

test('failed PDF loading destroys the loading task', async () => {
  let loadingTaskDestroy = 0;
  await assert.rejects(
    renderPdfPages(
      { name: 'broken.pdf', arrayBuffer: async () => new ArrayBuffer(8) },
      {
        pdfLoader: async () => ({
          getDocument: () => ({
            promise: Promise.reject(new Error('invalid PDF')),
            destroy: async () => { loadingTaskDestroy += 1; }
          })
        }),
        canvasFactory: () => { throw new Error('canvas should not be created'); }
      }
    ),
    /invalid PDF/
  );
  assert.equal(loadingTaskDestroy, 1);
});

test('PDF batches retain an earlier durable page when a later render fails', async () => {
  let documentDestroy = 0;
  const page = {
    getViewport: () => ({ width: 100, height: 150 }),
    render: () => ({ promise: Promise.resolve() }),
    cleanup() {}
  };
  const document = {
    numPages: 2,
    getPage: async (number) => {
      if (number === 2) throw new Error('second page fixture failure');
      return page;
    },
    destroy: async () => { documentDestroy += 1; }
  };
  const committed = [];
  const result = await renderPdfPages(
    { name: 'partial.pdf', arrayBuffer: async () => new ArrayBuffer(8) },
    {
      pdfLoader: async () => ({ getDocument: () => ({ promise: Promise.resolve(document) }) }),
      canvasFactory: () => ({ width: 0, height: 0, getContext: () => ({}), toDataURL: () => 'data:image/jpeg;base64,AA==' }),
      onPage: async (renderedPage) => { committed.push(renderedPage.pageNumber); }
    }
  );
  assert.deepEqual(committed, [1]);
  assert.deepEqual(result.pages.map((renderedPage) => renderedPage.pageNumber), [1]);
  assert.equal(result.summary.failed.length, 1);
  assert.match(result.summary.failed[0].message, /second page fixture failure/);
  assert.equal(documentDestroy, 1);
});

test('PDF proxy without destroy releases its loading task on successful completion', async () => {
  let destroyed = 0;
  const document = { numPages: 1, getPage: async () => ({ getViewport: () => ({ width: 10, height: 10 }), render: () => ({ promise: Promise.resolve() }), cleanup() {} }) };
  await renderPdfPages({ name: 'modern.pdf', arrayBuffer: async () => new ArrayBuffer(1) }, {
    pdfLoader: async () => ({ getDocument: () => ({ promise: Promise.resolve(document), destroy: async () => { destroyed++; } }) }),
    canvasFactory: () => ({ getContext: () => ({}), toDataURL: () => 'data:image/png;base64,AA==' })
  });
  assert.equal(destroyed, 1);
});
