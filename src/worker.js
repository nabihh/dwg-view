import { parseDrawing } from './parse.js';

console.warn = () => {}; // LibreDWG is very chatty

self.onmessage = async ({ data }) => {
  try {
    const scene = await parseDrawing(data.buffer, data.wasmDir, (stage) => self.postMessage({ stage }));
    const transfer = [scene.snaps.buffer];
    for (const b of scene.batches) for (const c of b.chunks) transfer.push(c.data.buffer);
    for (const f of scene.fills) transfer.push(f.data.buffer);
    for (const d of scene.defs) {
      transfer.push(d.snaps.buffer);
      for (const b of d.batches) for (const c of b.chunks) transfer.push(c.data.buffer);
      for (const f of d.fills) transfer.push(f.data.buffer);
    }
    self.postMessage({ scene }, transfer);
  } catch (err) {
    const memory = /memory|allocation/i.test(err?.message || '');
    self.postMessage({ error: memory ? 'This drawing is too large for the phone’s memory.' : err?.message || String(err) });
  }
};
