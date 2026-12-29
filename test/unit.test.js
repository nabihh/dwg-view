// node --test : geometry and text-markup logic that does not need a drawing file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { flatten, robustExtents } from '../src/flatten.js';
import { parseMText, decodeControlCodes } from '../src/mtext.js';
import { formatLength } from '../src/units.js';

const db = (entities, blocks = []) => ({
  header: { LTSCALE: 1, INSUNITS: 4 },
  tables: {
    LAYER: { entries: [{ name: 'A', colorIndex: 1 }, { name: 'F', colorIndex: 2, frozen: true }] },
    LTYPE: { entries: [] },
    STYLE: { entries: [] },
    DIMSTYLE: { entries: [] },
    BLOCK_RECORD: { entries: [{ name: '*Model_Space', entities }, ...blocks] },
  },
});
const line = (x0, y0, x1, y1, layer = 'A') => ({ type: 'LINE', layer, colorIndex: 256, startPoint: { x: x0, y: y0 }, endPoint: { x: x1, y: y1 } });

test('one broken entity does not stop the drawing', () => {
  const s = flatten(db([{ type: 'ELLIPSE', layer: 'A' }, line(0, 0, 10, 0)]));
  assert.equal(s.batches.length, 1);
  assert.deepEqual(s.warnings, ['1 object(s) could not be drawn']);
});

test('block contents on layer 0 follow the insert layer; a frozen insert layer hides the block', () => {
  const block = { name: 'B', entities: [line(0, 0, 1, 0, '0'), line(0, 1, 1, 1, 'A')] };
  const insert = (layer) => ({ type: 'INSERT', layer, name: 'B', insertionPoint: { x: 0, y: 0 }, xScale: 1, yScale: 1 });
  const s = flatten(db([insert('F')], [block]));
  const layer = (name) => s.layers.findIndex((l) => l.name === name);
  assert.deepEqual(s.batches.map((b) => [b.layer, b.gate]).sort(), [[layer('A'), layer('F')], [layer('F'), layer('F')]].sort());
});

test('fit ignores a stray object parked far away', () => {
  const boxes = Array.from({ length: 50 }, (_, i) => [i, i, i + 1, i + 1]);
  boxes.push([1e6, 1e6, 1e6 + 1, 1e6 + 1]);
  assert.deepEqual(robustExtents(boxes), [0, 0, 50, 50]);
});

test('MTEXT markup and control codes', () => {
  const lines = parseMText('{\\fArial|b0;ملاحظات:}\\P%%c600 \\S1^2;');
  assert.deepEqual(lines.map((l) => l.text), ['ملاحظات:', 'Ø600 1/2']);
  assert.equal(decodeControlCodes('\\U+0645\\U+062A\\U+0631 45%%d'), 'متر 45°');
});

test('lengths', () => {
  assert.equal(formatLength(8000, 'mm'), '8 m');
  assert.equal(formatLength(30.5, 'in'), '2′ 6 1/2″');
  assert.equal(formatLength(12.3456, null), '12.35 units');
});

test('a repeated heavy block is stored once, with its insertion styles and snaps', () => {
  const line = (i) => ({ type: 'LINE', layer: '0', startPoint: { x: i, y: 0 }, endPoint: { x: i, y: 10 } });
  const insert = (x, layer = 'A') => ({ type: 'INSERT', layer, name: 'CHAIR', insertionPoint: { x, y: 0 }, xScale: 1, yScale: 1 });
  const s = flatten(
    db(
      [insert(0), insert(100), insert(200)],
      [{ name: 'CHAIR', handle: 'B1', basePoint: { x: 0, y: 0 }, entities: Array.from({ length: 40 }, (_, i) => line(i)) }]
    )
  );
  assert.equal(s.defs.length, 1);
  assert.equal(s.insts.length, 3);
  assert.equal(s.batches.length, 0);
  assert.equal(s.defs[0].batches[0].layer, s.layers.findIndex((l) => l.name === 'A'));
  assert.equal(s.defs[0].snaps.length / 4, 80);
  const [a, , c] = s.insts;
  assert.equal(c.m[4] - a.m[4], 200);
  assert.equal(s.extents[2] - s.extents[0], 239);
});

test('a clipped block keeps its boundary, and the fit ignores what is cut off', () => {
  const block = { name: 'PLAN', handle: 'B1', basePoint: { x: 10, y: 0 }, entities: [line(10, 0, 1010, 1000)] };
  const insert = { type: 'INSERT', layer: 'A', name: 'PLAN', insertionPoint: { x: 500, y: 0 }, xScale: 1, yScale: 1, ownerDictionaryHardId: 'D1' };
  const data = db([insert], [block]);
  data.objects = {
    DICTIONARY: [{ handle: 'D1', entries: { ACAD_FILTER: 'D2' } }, { handle: 'D2', entries: { SPATIAL: 'F1' } }],
    SPATIAL_FILTER: [{ handle: 'F1', vertices: [{ x: 10, y: 0 }, { x: 110, y: 50 }] }],
  };
  const s = flatten(data);
  assert.equal(s.insts.length, 1);
  assert.equal(s.insts[0].clips[0].length, 4);
  assert.equal(s.extents[2] - s.extents[0], 100);
  assert.equal(s.extents[3] - s.extents[1], 50);
});

// An insert of a 1000x1000 block, clipped, with the matrices a CAD program stores.
const clippedPlan = (filter) => {
  const block = { name: 'PLAN', handle: 'B1', basePoint: { x: 10, y: 0 }, entities: [line(10, 0, 1010, 1000)] };
  const insert = { type: 'INSERT', layer: 'A', name: 'PLAN', insertionPoint: { x: 5000, y: 3000 }, xScale: 2, yScale: 2, ownerDictionaryHardId: 'D1' };
  const data = db([insert], [block]);
  data.objects = {
    DICTIONARY: [{ handle: 'D1', entries: { ACAD_FILTER: 'D2' } }, { handle: 'D2', entries: { SPATIAL: 'F1' } }],
    SPATIAL_FILTER: [{ handle: 'F1', ...filter }],
  };
  return flatten(data);
};
// drawing -> block is the inverse of p' = 2 (p - base) + insertion
const invertBlockMatrix = [0.5, 0, 0, -2490, 0, 0.5, 0, -1500, 0, 0, 1, 0];
const size = (s) => [s.extents[2] - s.extents[0], s.extents[3] - s.extents[1]];

test('a clip boundary stored in its own coordinate system lands on the block', () => {
  // boundary space is the drawing shifted so that the insertion point is its origin
  const s = clippedPlan({ vertices: [{ x: 0, y: 0 }, { x: 400, y: 200 }], matrix: [1, 0, 0, -5000, 0, 1, 0, -3000, 0, 0, 1, 0], invertBlockMatrix });
  assert.deepEqual(size(s), [400, 200]);
  assert.equal(s.warnings.length, 0);
});

test('a clip that is switched off, or misses the block, shows the whole block', () => {
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
  const off = clippedPlan({ vertices: [{ x: 5000, y: 3000 }, { x: 5400, y: 3200 }], clipBoundaryVisible: false, matrix: identity, invertBlockMatrix });
  assert.deepEqual(size(off), [2000, 2000]);
  const miss = clippedPlan({ vertices: [{ x: 90000, y: 90000 }, { x: 90400, y: 90200 }], matrix: identity, invertBlockMatrix });
  assert.deepEqual(size(miss), [2000, 2000]);
  assert.match(miss.warnings[0], /shown in full/);
});
