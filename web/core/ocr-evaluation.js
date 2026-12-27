function normalized(value) { return String(value ?? '').normalize('NFC').replace(/\r\n?/g, '\n'); }
export function levenshteinDistance(first, second) {
  const a=Array.from(first), b=Array.from(second); if(!a.length)return b.length;if(!b.length)return a.length;
  let previous=Array.from({length:b.length+1},(_,index)=>index);
  for(let row=1;row<=a.length;row+=1){const current=[row];for(let column=1;column<=b.length;column+=1){
    current[column]=Math.min(current[column-1]+1,previous[column]+1,previous[column-1]+(a[row-1]===b[column-1]?0:1));}previous=current;}
  return previous[b.length];
}
export function evaluateText(hypothesis, groundTruth) {
  const expected=normalized(groundTruth),actual=normalized(hypothesis),expectedChars=Array.from(expected),actualChars=Array.from(actual);
  const expectedWords=expected.trim()?expected.trim().split(/\s+/u):[],actualWords=actual.trim()?actual.trim().split(/\s+/u):[];
  const characterErrors=levenshteinDistance(actualChars,expectedChars),wordErrors=levenshteinDistance(actualWords,expectedWords);
  return {characterErrors,characters:expectedChars.length,cer:expectedChars.length?characterErrors/expectedChars.length:(actualChars.length?1:0),
    wordErrors,words:expectedWords.length,wer:expectedWords.length?wordErrors/expectedWords.length:(actualWords.length?1:0)};
}
export function evaluateRuns(runs = [], groundTruth = '') {
  return (Array.isArray(runs)?runs:[]).map((run)=>({runId:String(run?.id||''),engineId:String(run?.engineId||run?.engine||'unknown-ocr'),
    engineVersion:String(run?.engineVersion||''),...evaluateText(run?.text||'',groundTruth)}));
}
