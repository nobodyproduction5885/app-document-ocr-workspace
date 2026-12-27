import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateRuns, evaluateText, levenshteinDistance } from '../web/core/ocr-evaluation.js';
test('Levenshtein, CER, and WER retain Unicode distinctions',()=>{
  assert.equal(levenshteinDistance('kitten','sitting'),3);
  const exact=evaluateText('café Lilium','café Lilium');assert.equal(exact.cer,0);assert.equal(exact.wer,0);
  const changed=evaluateText('cafe Lilium','café Lilium');assert.ok(changed.cer>0);assert.equal(changed.wordErrors,1);
});
test('run evaluation records engine identity without altering run data',()=>{
  const runs=[{id:'r1',engineId:'tesseract-browser',engineVersion:'7.0.0',text:'flora texana'}];
  const result=evaluateRuns(runs,'flora texana');assert.equal(result[0].engineId,'tesseract-browser');assert.equal(result[0].cer,0);
});
