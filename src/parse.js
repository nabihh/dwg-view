// DWG bytes -> flattened scene. Shared by the Web Worker and the Node tests.
import { LibreDwg } from '../node_modules/@mlightcad/libredwg-web/lib/libredwg.js';
import { LibreEntityConverter } from '../node_modules/@mlightcad/libredwg-web/lib/converter/entityConverter.js';
import { Dwg_File_Type } from '../node_modules/@mlightcad/libredwg-web/lib/types/index.js';
import { flatten } from './flatten.js';

// The library converts all entities in one go; an exception in any one of them would lose the
// whole drawing. Guard each entity (and each insert's attributes) on its own.
let failed = 0;
const dropped = new Map(); // object -> type name, for entities the library has no converter for
const convertOne = LibreEntityConverter.prototype.convert;
LibreEntityConverter.prototype.convert = function (objectPtr) {
  try {
    const entity = convertOne.call(this, objectPtr);
    if (entity) return entity;
    const lib = this.libredwg;
    const base = lib.dwg_object_to_entity(objectPtr);
    const tio = lib.dwg_object_to_entity_tio(objectPtr);
    if (!base || !tio) return undefined;
    const name = String(lib.dwg_object_get_dxfname(objectPtr) || '');
    if (/^(ARC_DIMENSION|LARGE_RADIAL_DIMENSION)$/.test(name)) {
      // both carry their drawn geometry in an anonymous block, like any dimension
      return { ...this.getCommonAttrs(base), ...this.getDimensionCommonAttrs(tio), type: 'DIMENSION' };
    }
    if (!/^(VERTEX|SEQEND|ATTRIB|BLOCK|ENDBLK|$)/.test(name)) dropped.set(objectPtr, name);
    return undefined;
  } catch (err) {
    failed++;
    console.log('unreadable entity skipped:', err?.message);
    return undefined;
  }
};
const convertTableOne = LibreEntityConverter.prototype.convertTable;
LibreEntityConverter.prototype.convertTable = function (entity, common) {
  try {
    return convertTableOne.call(this, entity, common);
  } catch (err) {
    console.log('table cells unreadable:', err?.message);
    const read = (f) => this.libredwg.dwg_dynapi_entity_data(entity, f);
    const block = read('block_header');
    return { type: 'ACAD_TABLE', ...common, startPoint: read('ins_pt'), directionVector: read('horiz_direction'), blockRecordHandle: block ? this.libredwg.dwg_ref_get_id(block) : '', cells: [] };
  }
};

export function sniff(bytes) {
  const head = String.fromCharCode(...bytes.subarray(0, 6));
  if (/^(AC\d|MC0|AC1\.|AC2\.)/.test(head)) return Dwg_File_Type.DWG;
  const text = new TextDecoder('latin1').decode(bytes.subarray(0, 4096));
  if (text.startsWith('AutoCAD Binary DXF') || /^\s*(999[\s\S]*?\n)?\s*0\r?\n\s*SECTION/.test(text)) return Dwg_File_Type.DXF;
  return null;
}

export async function parseDrawing(buffer, wasmDir, progress = () => {}) {
  const bytes = new Uint8Array(buffer);
  const type = sniff(bytes);
  if (type === null) throw new Error('This is not a DWG drawing.');
  progress('Loading the DWG engine…');
  const lib = await LibreDwg.create(wasmDir);
  progress('Reading the drawing…');
  failed = 0;
  dropped.clear();
  let data;
  try {
    data = lib.dwg_read_data(buffer, type);
  } catch (err) {
    throw new Error(`Could not read this file (${err.message || err}).`);
  }
  if (!data) throw new Error('Could not read this file. It may be damaged or from an unsupported version.');
  progress('Converting…');
  const db = lib.convert(data);
  try {
    lib.dwg_free(data);
  } catch {
    /* the worker is discarded anyway */
  }
  progress('Preparing the view…');
  const scene = flatten(db);
  const kinds = new Map();
  for (const name of dropped.values()) kinds.set(name, (kinds.get(name) || 0) + 1);
  for (const [name, n] of kinds) scene.warnings.push(`${n} “${name}” object(s) are not supported`);
  if (failed) scene.warnings.unshift(`${failed} object(s) could not be read`);
  if (!scene.batches.length && !scene.fills.length && !scene.texts.length && !scene.dots.length && !scene.insts.length) {
    if (!db.tables.BLOCK_RECORD.entries.length) throw new Error('Could not read this file. It may be damaged or from an unsupported version.');
    scene.warnings.unshift('nothing drawable was found');
  }
  return scene;
}
