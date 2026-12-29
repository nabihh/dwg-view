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
