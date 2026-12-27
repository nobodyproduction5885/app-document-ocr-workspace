import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeOcrRun } from '../web/core/model/ocr-run.js';
import { createOcrRun } from '../web/core/evidence/run-record.js';

test('OCR run metadata preserves reproducible engine/model/runtime and job identity',()=>{
  const jobIdentity='ocrjob:'+'a'.repeat(64);
  const run=createOcrRun({text:'Text',regions:[],engine:'kraken',engineVersion:'6.0',engineId:'kraken-local',engineFamily:'kraken',execution:'local-server',
    models:['catmus-print'],runtime:{name:'kraken',version:'6.0',source:'local-executable'},capabilities:{layout:true,confidence:true,cancellation:true},
    jobIdentity});
  const normalized=normalizeOcrRun(run,new Set());
  assert.equal(normalized.engineId,'kraken-local');
  assert.deepEqual(normalized.models,['catmus-print']);
  assert.equal(normalized.runtime.name,'kraken');
  assert.equal(normalized.capabilities.layout,true);
  assert.equal(normalized.jobIdentity,jobIdentity);
});
