import test from 'node:test';
import assert from 'node:assert/strict';

import { createPage, createProject, createRegion } from '../web/core/model.js';
import { createWorkspaceStore } from '../web/core/store.js';

function historyStore() {
  const project = createProject('History contract');
  const page = createPage({
    label: 'Page 1',
    imageDataUrl: 'data:image/png;base64,AA==',
    width: 100,
    height: 100
  });
  page.regions = [createRegion({
    text: 'Original text',
    bbox: { x: 0, y: 0, w: 80, h: 20 }
  })];
  project.pages.push(page);
  return {
    page,
    store: createWorkspaceStore(project, { persistProject: async () => {}, saveDelay: 60_000 })
  };
}

test('recordPageHistory returns the exact undo entry used for failed-mutation cleanup', () => {
  const { page, store } = historyStore();
  const entry = store.recordPageHistory(page.id);

  assert.ok(entry);
  assert.equal(entry, store.state.undoStack.at(-1));
  assert.equal(entry.pageId, page.id);
  assert.notEqual(entry.page, page);
  assert.equal(entry.page.regions[0].text, 'Original text');

  page.regions[0].text = 'Mutated text';
  assert.equal(entry.page.regions[0].text, 'Original text');

  if (store.state.undoStack.at(-1) === entry) store.state.undoStack.pop();
  assert.equal(store.state.undoStack.length, 0);
});

test('recordPageHistory returns null without mutating history for an unknown page', () => {
  const { store } = historyStore();
  const before = store.state.undoStack.length;

  assert.equal(store.recordPageHistory('missing-page'), null);
  assert.equal(store.state.undoStack.length, before);
});
