import { regionMatchScore } from './evidence/match.js';
import { finiteConfidence, normalizeComparableText } from './evidence/shared.js';
import { clamp } from './utils.js';
function profileFor(run, profiles = {}) {
  const alias = { 'tesseract-browser': 'browser', 'tesseract-native': 'native', 'kraken-local': 'kraken' }[run?.engineId];
  return profiles[run?.engineId] || (alias ? profiles[alias] : null) || profiles[run?.engine] || {};
}
export function calibrateConfidence(value, profile = {}) {
  const confidence = finiteConfidence(value); if (confidence == null) return null;
  const scale = Number.isFinite(Number(profile.scale)) ? Number(profile.scale) : 1;
  const offset = Number.isFinite(Number(profile.offset)) ? Number(profile.offset) : 0;
  const minimum = Number.isFinite(Number(profile.minimum)) ? Number(profile.minimum) : 0;
  const maximum = Number.isFinite(Number(profile.maximum)) ? Number(profile.maximum) : 100;
  return clamp(confidence * scale + offset, Math.min(minimum, maximum), Math.max(minimum, maximum));
}
function languageAgreement(first, second) {
  const a = String(first?.language || '').trim().toLowerCase(); const b = String(second?.language || '').trim().toLowerCase();
  return a && b && a === b ? 1 : 0;
}
function orderAgreement(first, second) {
  const a = Number(first?.order); const b = Number(second?.order);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0; return 1 / (1 + Math.abs(a - b));
}
export function consensusMatchScore(first, second, pageWidth, pageHeight) {
  const base = regionMatchScore(first, second, pageWidth, pageHeight);
  const score = clamp(base.score * 0.9 + languageAgreement(first, second) * 0.05 + orderAgreement(first, second) * 0.05, 0, 1);
  return { ...base, score, eligible: base.eligible && score >= 0.31 };
}
function mean(values) { const usable = values.filter(Number.isFinite); return usable.length ? usable.reduce((sum,value)=>sum+value,0)/usable.length : null; }
function bestCandidate(candidates) {
  return [...candidates].sort((a,b)=>(b.calibratedConfidence??-1)-(a.calibratedConfidence??-1)||a.runIndex-b.runIndex||a.regionIndex-b.regionIndex)[0];
}
export function buildOcrConsensus(runs = [], { calibrations = {}, minimumScore = 0.31 } = {}) {
  const usableRuns = (Array.isArray(runs) ? runs : []).filter((run)=>run && Array.isArray(run.regions));
  const candidates=[];
  usableRuns.forEach((run,runIndex)=>run.regions.forEach((region,regionIndex)=>candidates.push({
    run,runIndex,region,regionIndex,runId:String(run.id||`run-${runIndex+1}`),engineId:String(run.engineId||run.engine||'unknown-ocr'),
    calibratedConfidence:calibrateConfidence(region.confidence,profileFor(run,calibrations))
  })));
  const parents=candidates.map((_,i)=>i); const runSets=candidates.map((candidate)=>new Set([candidate.runId]));
  const find=(index)=>{ while(parents[index]!==index){ parents[index]=parents[parents[index]]; index=parents[index]; } return index; };
  const unite=(left,right)=>{ let a=find(left),b=find(right); if(a===b)return; if([...runSets[a]].some((id)=>runSets[b].has(id)))return;
    if(runSets[a].size<runSets[b].size)[a,b]=[b,a]; parents[b]=a; for(const id of runSets[b])runSets[a].add(id); };
  const width=Math.max(1,...usableRuns.map((run)=>Number(run.imageWidth)||0)); const height=Math.max(1,...usableRuns.map((run)=>Number(run.imageHeight)||0));
  const pairs=[];
  for(let left=0;left<candidates.length;left+=1) for(let right=left+1;right<candidates.length;right+=1){
    if(candidates[left].runId===candidates[right].runId)continue;
    const metrics=consensusMatchScore(candidates[left].region,candidates[right].region,width,height);
    if(metrics.eligible&&metrics.score>=minimumScore)pairs.push({left,right,...metrics});
  }
  pairs.sort((a,b)=>b.score-a.score||b.similarity-a.similarity||b.iou-a.iou||a.left-b.left||a.right-b.right); for(const pair of pairs)unite(pair.left,pair.right);
  const grouped=new Map(); candidates.forEach((candidate,index)=>{const root=find(index);if(!grouped.has(root))grouped.set(root,[]);grouped.get(root).push(candidate);});
  const clusters=[...grouped.values()].map((members,clusterIndex)=>{
    const readings=new Map(); for(const candidate of members){const key=normalizeComparableText(candidate.region.text);if(!readings.has(key))readings.set(key,[]);readings.get(key).push(candidate);}
    const ranked=[...readings.entries()].map(([key,entries])=>({key,entries,support:new Set(entries.map((e)=>e.runId)).size,
      meanConfidence:mean(entries.map((e)=>e.calibratedConfidence)),representative:bestCandidate(entries)}))
      .sort((a,b)=>b.support-a.support||(b.meanConfidence??-1)-(a.meanConfidence??-1)||a.key.localeCompare(b.key));
    const winner=ranked[0]; const tied=ranked.length>1&&ranked[1].support===winner.support&&(ranked[1].meanConfidence??-1)===(winner.meanConfidence??-1);
    const clusterRunIds=[...new Set(members.map((e)=>e.runId))].sort(); const supportingRunIds=[...new Set(winner.entries.map((e)=>e.runId))].sort();
    const outlierRunIds=clusterRunIds.filter((id)=>!supportingRunIds.includes(id)); const representative=winner.representative;
    return {id:`consensus-${clusterIndex+1}`,advisory:true,consensusText:representative.region.text,normalizedText:winner.key,type:representative.region.type||'paragraph',
      language:representative.region.language||'',bbox:structuredClone(representative.region.bbox||{x:0,y:0,w:0,h:0}),
      order:Math.min(...members.map((e)=>Number(e.region.order)||Number.MAX_SAFE_INTEGER)),calibratedConfidence:winner.meanConfidence,
      agreement:clusterRunIds.length?supportingRunIds.length/clusterRunIds.length:0,coverage:usableRuns.length?clusterRunIds.length/usableRuns.length:0,
      supportingRunIds,outlierRunIds,ambiguous:tied||supportingRunIds.length<clusterRunIds.length,
      readings:ranked.map((reading)=>({text:reading.representative.region.text,normalizedText:reading.key,support:reading.support,
        runIds:[...new Set(reading.entries.map((e)=>e.runId))].sort(),calibratedConfidence:reading.meanConfidence}))};
  });
  clusters.sort((a,b)=>a.order-b.order||a.bbox.y-b.bbox.y||a.bbox.x-b.bbox.x||a.id.localeCompare(b.id));
  return {runCount:usableRuns.length,engineIds:[...new Set(usableRuns.map((run)=>String(run.engineId||run.engine||'unknown-ocr')))].sort(),
    clusters,unanimous:clusters.filter((c)=>!c.ambiguous&&c.supportingRunIds.length>1).length,disputed:clusters.filter((c)=>c.ambiguous).length};
}
