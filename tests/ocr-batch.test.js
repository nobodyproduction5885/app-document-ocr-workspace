import test from 'node:test';
import assert from 'node:assert/strict';
import { buildOcrWorkItems, closeOcrEngineSessions, configuredEngineIds, openOcrEngineSessions } from '../web/core/ocr-batch.js';

test('configured engines are ordered, unique, bounded, and legacy compatible',()=>{
  assert.deepEqual(configuredEngineIds({ocrEngine:'native'}),['native']);
  assert.deepEqual(configuredEngineIds({ocrEngines:['browser','kraken','browser','native']}),['browser','kraken','native']);
});

test('session opening preserves usable engines when another is unavailable',async()=>{
  const closed=[];
  const engines={
    browser:{label:'Browser',diagnose:async()=>({available:true}),openSession:async()=>({close:async()=>closed.push('browser')})},
    native:{label:'Native',diagnose:async()=>({available:false,reason:'missing'}),openSession:async()=>{throw new Error('should not open');}}
  };
  const registry={resolve:(id)=>engines[id]||null};
  const {sessions,failures}=await openOcrEngineSessions(registry,['browser','native','unknown']);
  assert.deepEqual([...sessions.keys()],['browser']);
  assert.deepEqual(failures.map((f)=>f.engineId),['native','unknown']);
  assert.deepEqual(buildOcrWorkItems([{id:'p1'},{id:'p2'}],sessions).map((item)=>[item.page.id,item.engineId]),[['p1','browser'],['p2','browser']]);
  assert.deepEqual(await closeOcrEngineSessions(sessions),[]);
  assert.deepEqual(closed,['browser']);
});
