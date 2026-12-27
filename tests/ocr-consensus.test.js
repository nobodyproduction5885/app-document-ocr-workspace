import test from 'node:test';
import assert from 'node:assert/strict';
import { buildOcrConsensus, calibrateConfidence } from '../web/core/ocr-consensus.js';
const region=(text,confidence,x=10,order=1)=>({text,confidence,order,type:'paragraph',language:'lat',geometryProvenance:'ocr',bbox:{x,y:10,w:70,h:20}});
test('consensus is advisory, reproducible, and identifies an outlier without mutating runs',()=>{
  const runs=[
    {id:'r1',engineId:'a',imageWidth:100,imageHeight:100,regions:[region('Species alba',80)]},
    {id:'r2',engineId:'b',imageWidth:100,imageHeight:100,regions:[region('Species alba',70)]},
    {id:'r3',engineId:'c',imageWidth:100,imageHeight:100,regions:[region('Species alha',99)]}
  ];
  const before=structuredClone(runs);const result=buildOcrConsensus(runs);
  assert.equal(result.clusters.length,1);assert.equal(result.clusters[0].advisory,true);assert.equal(result.clusters[0].consensusText,'Species alba');
  assert.deepEqual(result.clusters[0].supportingRunIds,['r1','r2']);assert.deepEqual(result.clusters[0].outlierRunIds,['r3']);assert.equal(result.disputed,1);assert.deepEqual(runs,before);
});
test('calibration is per engine and can break equal-support confidence ties deterministically',()=>{
  assert.equal(calibrateConfidence(80,{scale:0.5,offset:10}),50);
  const runs=[{id:'r1',engineId:'a',imageWidth:100,imageHeight:100,regions:[region('lilium',80)]},{id:'r2',engineId:'b',imageWidth:100,imageHeight:100,regions:[region('Liliurn',80)]}];
  const result=buildOcrConsensus(runs,{calibrations:{a:{offset:10},b:{offset:-10}}});
  assert.equal(result.clusters[0].consensusText,'lilium');assert.equal(result.clusters[0].ambiguous,true);
});
