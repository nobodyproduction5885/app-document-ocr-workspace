import test from 'node:test';
import assert from 'node:assert/strict';
import { OcrEngineRegistry, createBrowserTesseractEngine, createKrakenEngine, createNativeTesseractEngine } from '../web/core/ocr-engine.js';

test('engine registry resolves legacy aliases through one contract', () => {
  const registry = new OcrEngineRegistry([{ id:'fixture', aliases:['legacy'], label:'Fixture', engineFamily:'fixture', execution:'browser',
    openSession:async()=>({recognize:async()=>({}),close:async()=>{}}) }]);
  assert.equal(registry.resolve('legacy').id,'fixture');
  assert.throws(()=>registry.register({id:'other',aliases:['legacy'],openSession:async()=>({})}),/Duplicate OCR engine alias/);
});

test('browser Tesseract adapter enriches results and cleans up through common session API', async () => {
  let terminated=0;
  const engine=createBrowserTesseractEngine({sessionFactory:async()=>({
    recognize:async()=>({engine:'tesseract.js',engineVersion:'7.0.0',text:'Species',regions:[]}),
    terminate:async()=>{terminated+=1;}
  })});
  const session=await engine.openSession({languages:['eng','lat'],psm:'3'});
  const result=await session.recognize('data:image/png;base64,AA==',100,100);
  assert.equal(result.engineId,'tesseract-browser');
  assert.equal(result.engineFamily,'tesseract');
  assert.deepEqual(result.models,['tessdata:eng','tessdata:lat']);
  assert.equal(result.runtime.version,'7.0.0');
  await session.close(); await session.close(); assert.equal(terminated,1);
});

test('native Tesseract adapter reports bounded non-preemptive process capability', async () => {
  let calls=0; const controller=new AbortController();
  const engine=createNativeTesseractEngine({status:{available:true,version:'5.5.0',languages:['eng','lat']},runner:async({signal})=>{
    calls+=1;assert.equal(signal,controller.signal);return{engine:'native-tesseract',engineVersion:'5.5.0',text:'Text',regions:[]};}});
  const diagnostic=await engine.diagnose(); assert.equal(diagnostic.available,true);
  const session=await engine.openSession({languages:['eng'],psm:'6',signal:controller.signal});
  const result=await session.recognize('data:image/png;base64,AA==',10,20);
  assert.equal(result.engineId,'tesseract-native'); assert.equal(result.execution,'local-server'); assert.equal(engine.capabilities.cancellation,false); assert.equal(calls,1); await session.close();
});

test('Kraken adapter is unavailable until explicitly configured and preserves model identity', async () => {
  const unavailable = createKrakenEngine({ status: { available: false, error: 'Kraken requires an explicitly configured local recognition model.' } });
  assert.equal((await unavailable.diagnose()).available, false);
  const engine = createKrakenEngine({
    status: { available: true, version: '6.0.2', modelId: 'historical@sha256:test' },
    runner: async () => ({ engine: 'kraken', engineVersion: '6.0.2', text: 'Flora', regions: [] })
  });
  const session = await engine.openSession({});
  const result = await session.recognize('data:image/png;base64,AA==', 100, 100);
  assert.equal(result.engineId, 'kraken-local');
  assert.deepEqual(result.models, ['historical@sha256:test']);
  assert.equal(result.capabilities.cancellation, false);
  await session.close();
});
