import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeProject } from '../web/core/model.js';

test('OCR engine selections migrate from legacy single-engine settings and remain bounded',()=>{
  const legacy=normalizeProject({title:'Legacy',settings:{ocrEngine:'native'},pages:[]});
  assert.equal(legacy.settings.ocrEngine,'native');
  assert.deepEqual(legacy.settings.ocrEngines,['native']);
  const multi=normalizeProject({title:'Multi',settings:{ocrEngine:'browser',ocrEngines:['browser','kraken','browser','native','unknown'],
    ocrCalibration:{browser:{scale:1.2,offset:-3},kraken:{scale:99,minimum:-4,maximum:200},unknown:{scale:2}}},pages:[]});
  assert.deepEqual(multi.settings.ocrEngines,['browser','kraken','native']);
  assert.equal(multi.settings.ocrCalibration.browser.scale,1.2);
  assert.equal(multi.settings.ocrCalibration.kraken.scale,3);
  assert.equal(multi.settings.ocrCalibration.kraken.minimum,0);
  assert.equal(multi.settings.ocrCalibration.kraken.maximum,100);
  assert.equal(multi.settings.ocrCalibration.unknown,undefined);
});
