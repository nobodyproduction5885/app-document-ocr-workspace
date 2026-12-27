import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createProject, createPage, createRegion, normalizeProject } from '../web/core/model.js';
import { createWorkspaceStore } from '../web/core/store.js';
import { applyOcrRun, replaceCanonicalWithRun } from '../web/core/evidence/apply.js';
import { createOcrRun } from '../web/core/evidence/run-record.js';
import { acceptAlternative, dismissAlternative } from '../web/core/evidence/decisions.js';
import { regionMatchScore } from '../web/core/evidence/match.js';
import { restoreCanonicalRevision } from '../web/core/revisions.js';
import { mergeRegions, splitRegion, regionsFromPlainText, inferRegionsFromLines } from '../web/core/layout.js';
import { sourceBboxToProcessed, processedBboxToSource, ocrResultInSourceCoordinates } from '../web/core/geometry.js';
import { bhlPageLabel } from '../web/core/bhl.js';
import { adjustToneChannel, preprocessImage } from '../web/core/preprocess.js';

function zipRoundTrip(project) {
  const python=spawnSync('python',['-c','import json,sys; import server; p=json.loads(sys.stdin.buffer.read().decode("utf-8")); _,z=server.build_project_archive({"project":p}); print(json.dumps(server.secure_unpack_project_archive(z,server.ARCHIVE_LIMITS)))'],{input:JSON.stringify(project),encoding:'utf8'});
  assert.equal(python.status,0,python.stderr);
  return normalizeProject(JSON.parse(python.stdout));
}
function historyFixture() {
  const project=createProject('History');
  const page=createPage({imageDataUrl:'data:image/png;base64,AA==',width:320,height:180,regions:[{
    text:'User-corrected café\nAdiantum capillus-veneris',geometryProvenance:'manual',bbox:{x:20,y:30,w:210,h:40},
    alternatives:[{id:'open-a',status:'open',text:'Full-region reading'},{id:'accepted-a',status:'accepted',text:'Accepted reading'},{id:'dismissed-a',status:'dismissed',text:'Dismissed reading'}]
  }]});
  const run=createOcrRun({engine:'fixture',text:'OCR reading',regions:[{text:'OCR reading',geometryProvenance:'ocr',bbox:{x:20,y:30,w:210,h:40}}]},{imageWidth:320,imageHeight:180});
  page.ocrRuns.push(run);page.regions[0].evidenceRunIds=[run.id];project.pages.push(page);
  const store=createWorkspaceStore(project,{persistProject:async()=>{},saveDelay:60000});
  return {project,page,store,run};
}

test('canonical revision restoration preserves current state, evidence, decisions and atomic undo/redo', async () => {
  const {project,page,store,run}=historyFixture();const corrected=structuredClone(page.regions);
  replaceCanonicalWithRun(page,run,{registerRun:false});const revisionId=page.canonicalRevisions[0].id;
  const replaced=structuredClone(page);store.recordPageHistory(page.id);
  assert.equal(restoreCanonicalRevision(page,revisionId),true);store.markDirty();await store.saveNow();
  assert.deepEqual(page.regions,corrected);assert.deepEqual(page.ocrRuns,replaced.ocrRuns);
  assert.deepEqual(page.canonicalRevisions.at(-1).regions,replaced.regions);
  const restored=structuredClone(page);store.undo();assert.deepEqual(page,replaced);store.redo();assert.deepEqual(page,restored);
  const loaded=normalizeProject(JSON.parse(JSON.stringify(project)));const zipped=zipRoundTrip(project);
  for(const round of [loaded,zipped]) {
    assert.deepEqual(round.pages[0].regions,corrected);assert.equal(round.pages[0].canonicalRevisions.length,2);
    assert.equal(round.pages[0].regions[0].geometryProvenance,'manual');
    assert.equal(restoreCanonicalRevision(round.pages[0],round.pages[0].canonicalRevisions.at(-1).id),true);
    assert.equal(round.pages[0].regions[0].text,'OCR reading');
  }
});

test('canonical history is bounded and can restore its oldest entry even when appending evicts it', () => {
  const {page,run}=historyFixture();
  for(let i=0;i<24;i++){page.regions[0].text=`Correction ${i}`;replaceCanonicalWithRun(page,run,{registerRun:false});}
  assert.equal(page.canonicalRevisions.length,20);const chosen=structuredClone(page.canonicalRevisions[0]);
  assert.equal(restoreCanonicalRevision(page,chosen.id),true);assert.equal(page.canonicalRevisions.length,20);assert.deepEqual(page.regions,chosen.regions);
  const before=structuredClone(page);assert.equal(restoreCanonicalRevision(page,'missing'),false);assert.deepEqual(page,before);
});

for(const operation of ['merge','split']) test(`${operation} invalidates open structural alternatives and preserves decisions through undo redo reload JSON ZIP`, () => {
  const {project,page,store}=historyFixture();
  if(operation==='merge')page.regions.push(createRegion({text:'Another line',order:2,bbox:{x:20,y:80,w:210,h:20},alternatives:[{id:'open-b',status:'open',text:'Another candidate'}]}));
  const before=structuredClone(page);store.recordPageHistory(page.id);
  page.regions=operation==='split'?splitRegion(page.regions[0]):[mergeRegions(...page.regions)];store.markDirty();
  const after=structuredClone(page);store.undo();assert.deepEqual(page,before);store.redo();assert.deepEqual(page,after);
  for(const round of [project,normalizeProject(JSON.parse(JSON.stringify(project))),zipRoundTrip(project)]){
    const regions=round.pages[0].regions;
    if(operation==='split')assert.ok(regions.every(r=>r.rawText===''));
    const alternatives=regions.flatMap(region=>region.alternatives);
    assert.equal(new Set(alternatives.map(a=>a.id)).size,alternatives.length);
    assert.ok(alternatives.some(a=>a.status==='accepted'));assert.ok(alternatives.some(a=>a.status==='dismissed'));
    assert.equal(alternatives.filter(a=>a.status==='open').length,0);
    for(const region of regions)for(const alternative of region.alternatives){assert.equal(acceptAlternative(region,alternative.id),false);assert.equal(dismissAlternative(region,alternative.id),false);}
    assert.equal(round.pages[0].ocrRuns.length,1);
  }
});

for(const [rotation,expected] of [[0,{x:20,y:30,w:80,h:40}],[90,{x:110,y:20,w:40,h:80}],[180,{x:220,y:110,w:80,h:40}],[270,{x:30,y:220,w:40,h:80}]]) test(`source and processed boxes round trip at ${rotation} degrees on a non-square image`,()=>{
  const source={x:20,y:30,w:80,h:40};
  assert.deepEqual(sourceBboxToProcessed(source,320,180,rotation),expected);
  assert.deepEqual(processedBboxToSource(expected,320,180,rotation),source);
  const page=createPage({width:320,height:180});
  const result=ocrResultInSourceCoordinates({regions:[{text:'Café',bbox:expected,geometryProvenance:'ocr'}]},page,rotation);
  const run=createOcrRun(result,{imageWidth:320,imageHeight:180,preprocessing:{rotation}});
  applyOcrRun(page,run);assert.deepEqual(page.regions[0].bbox,source);
  page.regions[0].text='User correction';replaceCanonicalWithRun(page,run,{registerRun:false});
  assert.deepEqual(page.regions[0].bbox,source);assert.equal(page.ocrRuns.length,1);
});

test('geometry provenance is bounded, conserved and prevents synthetic boxes from acting as measured evidence',()=>{
  const measured=inferRegionsFromLines([{text:'Fern',bbox:{x:20,y:30,w:100,h:20},confidence:90}],320,180)[0];
  assert.equal(measured.geometryProvenance,'ocr');
  const estimated=regionsFromPlainText('Adiantum',320,180)[0];assert.equal(estimated.geometryProvenance,'estimated');
  const unknown=createRegion({geometryProvenance:'invented'});assert.equal(unknown.geometryProvenance,'unknown');
  for(const provenance of ['unknown','estimated']){
    const candidate={...measured,text:'Unrelated completely different words',geometryProvenance:provenance};
    assert.equal(regionMatchScore(measured,candidate,320,180).eligible,false);
    candidate.text=measured.text;assert.equal(regionMatchScore(measured,candidate,320,180).eligible,true);
    assert.equal(regionMatchScore(measured,candidate,320,180).iou,0);
  }
  assert.ok(regionMatchScore(measured,{...measured,text:'Different'},320,180).iou>0);
});

test('all accepted contrast values keep black midtone white ordered without inversion',()=>{
  for(let hundredths=25;hundredths<=200;hundredths++){
    const contrast=hundredths/100;const [black,mid,white]=[0,128,255].map(value=>adjustToneChannel(value,1,contrast));
    assert.ok(black<mid && mid<white,`contrast ${contrast}`);assert.equal(mid,128);
    assert.ok(black>=0 && white<=255);
  }
});


test('keyless BHL page labels use the supplied PageID, not an invented page number',()=>{
  assert.equal(bhlPageLabel({},'1129623'),'BHL page 1129623');
  assert.equal(bhlPageLabel({PageNumber:'237',PageID:'1129623'}),'Page 237');
});

test('preprocessing inverts black midtone white only when Invert is explicitly enabled', async (t)=>{
  const originalImage=globalThis.Image, originalDocument=globalThis.document;
  t.after(()=>{globalThis.Image=originalImage;globalThis.document=originalDocument;});
  globalThis.Image=class {naturalWidth=3;naturalHeight=1;set src(_value){this.onload();}};
  let output;
  globalThis.document={createElement:()=>({width:3,height:1,toDataURL:()=>'',getContext:()=>({
    save(){},translate(){},rotate(){},drawImage(){},restore(){},
    getImageData:()=>({data:new Uint8ClampedArray([0,0,0,255,128,128,128,255,255,255,255,255])}),
    putImageData:(data)=>{output=[data.data[0],data.data[4],data.data[8]];}
  })})};
  for(let step=25;step<=200;step++){
    await preprocessImage('fixture',{contrast:step/100,invert:false});const normal=[...output];
    assert.ok(normal[0]<normal[1] && normal[1]<normal[2]);
    await preprocessImage('fixture',{contrast:step/100,invert:true});
    assert.deepEqual(output,normal.map(value=>255-value));
  }
});


test('processed-image normalization tolerates malformed legacy run containers without inventing geometry', () => {
  for (const ocrRuns of [{}, 42, 'not runs', null]) {
    const project = normalizeProject({pages: [{image: {
      originalDataUrl: 'data:image/png;base64,AA==', width: 320, height: 180,
      processedDataUrl: 'data:image/png;base64,AA==', processedWidth: 180, processedHeight: 320
    }, ocrRuns, regions: [{text: 'Correction'}]}], settings: {preprocessing: {rotation: 90}}});
    assert.equal(project.pages[0].image.processedRotation, 90);
    assert.deepEqual(project.pages[0].ocrRuns, []);
    assert.equal(project.pages[0].regions[0].geometryProvenance, 'unknown');
  }
});
