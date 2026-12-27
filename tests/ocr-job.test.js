import test from 'node:test';
import assert from 'node:assert/strict';
import { createOcrJob, findCommittedOcrJobRun, runOcrJob } from '../web/core/ocr-job.js';

function registry(version='1') {
  const descriptor={id:'fixture',family:'fixture',execution:'browser',version,models:['m1'],runtime:{name:'fixture',version,source:'test',integrity:''}};
  const engine={descriptor,label:'Fixture',diagnose:async()=>({available:true}),openSession:async()=>({
    recognize:async()=>({engine:'fixture',engineVersion:version,text:'Text',regions:[]}),close:async()=>{}
  })};
  return {resolve:(id)=>id==='fixture'?engine:null};
}
const processed={dataUrl:'data:image/png;base64,AA==',width:1,height:1,rotation:0};

test('OCR job item identities are resume-stable but distinct across deliberate jobs',async()=>{
  const settings={languages:['eng'],pageSegmentationMode:'3',ocrApplyMode:'replace',preprocessing:{rotation:0}};
  const first=await createOcrJob([{id:'p1'},{id:'p2'}],registry(),['fixture'],settings);
  const resumed=structuredClone(first);
  const second=await createOcrJob([{id:'p1'},{id:'p2'}],registry(),['fixture'],settings);
  assert.deepEqual(first.sources.map((s)=>s.identity),resumed.sources.map((s)=>s.identity));
  assert.notDeepEqual(first.sources.map((s)=>s.identity),second.sources.map((s)=>s.identity));
  assert.equal(first.config.settings.ocrApplyMode,'compare');
  assert.match(first.sources[0].identity,/^ocrjob:[a-f0-9]{64}$/);
});

test('resume reconciliation reads committed state rather than an unsaved working-cache run',async()=>{
  const job=await createOcrJob([{id:'p1'}],registry(),['fixture'],{languages:['eng'],pageSegmentationMode:'3',preprocessing:{}});
  const identity=job.sources[0].identity;
  const working={id:'p1',image:{originalDataUrl:'data:image/png;base64,AA==',width:1,height:1},ocrRuns:[{jobIdentity:identity}]};
  const committed={...structuredClone(working),ocrRuns:[]};
  let commits=0;
  await runOcrJob(job,{
    registry:registry(),loadPage:async()=>working,loadCommittedPage:async()=>committed,saveJob:async()=>job,
    preprocess:async()=>processed,
    commitResult:async()=>{commits+=1;}
  });
  assert.equal(commits,1);
  assert.equal(job.completed.length,1);
});

test('job reconciles an actually durable run before recognition',async()=>{
  const job=await createOcrJob([{id:'p1'}],registry(),['fixture'],{languages:['eng'],pageSegmentationMode:'3',preprocessing:{}});
  const page={id:'p1',image:{originalDataUrl:'data:image/png;base64,AA==',width:1,height:1},ocrRuns:[{jobIdentity:job.sources[0].identity}]};
  let committed=0;
  await runOcrJob(job,{registry:registry(),loadPage:async()=>page,loadCommittedPage:async()=>page,saveJob:async()=>job,
    preprocess:async()=>processed,commitResult:async()=>{committed+=1;}});
  assert.equal(committed,0); assert.equal(job.completed.length,1);
});

test('job refuses silent engine version changes and records a failed item',async()=>{
  const job=await createOcrJob([{id:'p1'}],registry('1'),['fixture'],{languages:['eng'],pageSegmentationMode:'3',preprocessing:{}});
  const page={id:'p1',image:{originalDataUrl:'data:image/png;base64,AA==',width:1,height:1},ocrRuns:[]};
  await runOcrJob(job,{registry:registry('2'),loadPage:async()=>page,saveJob:async()=>job,
    preprocess:async()=>processed,commitResult:async()=>{throw new Error('must not commit');}});
  assert.equal(job.state,'failed'); assert.equal(job.failed.length,1); assert.match(job.failed[0].message,/version|runtime|model/);
});

test('job identity lookup is exact',()=>{
  const identity='ocrjob:'+'a'.repeat(64);
  assert.equal(findCommittedOcrJobRun({ocrRuns:[{jobIdentity:identity}]},identity)?.jobIdentity,identity);
  assert.equal(findCommittedOcrJobRun({ocrRuns:[{jobIdentity:'ocrjob:'+'b'.repeat(64)}]},identity),null);
});
