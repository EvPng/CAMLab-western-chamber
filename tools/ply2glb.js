// Parse the binary PLY (per-vertex xyz+rgb, per-face indices + 6 texcoords),
// de-index into a triangle soup, then weld + Draco-compress into a GLB.
const fs = require('fs');
const path = require('path');
const { Document, NodeIO } = require('@gltf-transform/core');
const { KHRDracoMeshCompression } = require('@gltf-transform/extensions');
const { weld, prune, dedup } = require('@gltf-transform/functions');
const draco3d = require('draco3dgltf');

const SRC = process.argv[2] || path.join(__dirname, '..', 'models', 'mesh.ply');
const DST = process.argv[3] || path.join(__dirname, '..', 'models', 'mesh.glb');

function parseHeader(buf) {
  const text = buf.slice(0, 4096).toString('latin1');
  const end = text.indexOf('end_header\n');
  if (end < 0) throw new Error('no end_header in first 4KB');
  const lines = text.slice(0, end).split('\n').map((l) => l.trim());
  const elements = [];
  let cur = null;
  for (const line of lines) {
    const t = line.split(/\s+/);
    if (t[0] === 'format' && t[1] !== 'binary_little_endian') {
      throw new Error('expected binary_little_endian, got ' + t[1]);
    }
    if (t[0] === 'element') {
      cur = { name: t[1], count: parseInt(t[2], 10), props: [] };
      elements.push(cur);
    } else if (t[0] === 'property' && cur) {
      if (t[1] === 'list') cur.props.push({ list: true, countType: t[2], type: t[3], name: t[4] });
      else cur.props.push({ list: false, type: t[1], name: t[2] });
    }
  }
  return { elements, dataStart: end + 'end_header\n'.length };
}

const SIZES = { char: 1, uchar: 1, int8: 1, uint8: 1, short: 2, ushort: 2, int16: 2, uint16: 2,
                int: 4, uint: 4, int32: 4, uint32: 4, float: 4, float32: 4, double: 8, float64: 8 };

function main() {
  const buf = fs.readFileSync(SRC);
  const { elements, dataStart } = parseHeader(buf);
  const vertEl = elements.find((e) => e.name === 'vertex');
  const faceEl = elements.find((e) => e.name === 'face');
  console.log(`vertices: ${vertEl.count}  faces: ${faceEl.count}`);

  // --- vertices ---
  const vStride = vertEl.props.reduce((n, p) => n + SIZES[p.type], 0);
  const vOff = {};
  { let o = 0; for (const p of vertEl.props) { vOff[p.name] = o; o += SIZES[p.type]; } }
  if (vOff.x === undefined) throw new Error('vertex element missing x/y/z');

  const positions = new Float32Array(vertEl.count * 3);
  for (let i = 0; i < vertEl.count; i++) {
    const b = dataStart + i * vStride;
    positions[i * 3 + 0] = buf.readFloatLE(b + vOff.x);
    positions[i * 3 + 1] = buf.readFloatLE(b + vOff.y);
    positions[i * 3 + 2] = buf.readFloatLE(b + vOff.z);
  }

  // --- faces: de-index, because texcoords are per corner ---
  const outPos = new Float32Array(faceEl.count * 9);
  const outUv = new Float32Array(faceEl.count * 6);
  let p = dataStart + vertEl.count * vStride;
  let w = 0;

  for (let f = 0; f < faceEl.count; f++) {
    let idx = null;
    let uv = null;
    for (const prop of faceEl.props) {
      const n = buf.readUInt8(p); p += 1; // list counts are uchar in this file
      const sz = SIZES[prop.type];
      if (prop.name === 'vertex_indices' || prop.name === 'vertex_index') {
        if (n !== 3) throw new Error(`face ${f} has ${n} corners; only triangles supported`);
        idx = [buf.readInt32LE(p), buf.readInt32LE(p + 4), buf.readInt32LE(p + 8)];
      } else if (prop.name === 'texcoord') {
        if (n !== 6) throw new Error(`face ${f} has ${n} texcoord floats, expected 6`);
        uv = [];
        for (let k = 0; k < 6; k++) uv.push(buf.readFloatLE(p + k * 4));
      }
      p += n * sz;
    }
    for (let c = 0; c < 3; c++) {
      const v = idx[c] * 3;
      outPos[w * 3 + 0] = positions[v + 0];
      outPos[w * 3 + 1] = positions[v + 1];
      outPos[w * 3 + 2] = positions[v + 2];
      outUv[w * 2 + 0] = uv[c * 2 + 0];
      // PLY texcoords are bottom-up like OpenGL; three.js/glTF agree, so pass through.
      outUv[w * 2 + 1] = uv[c * 2 + 1];
      w++;
    }
  }
  if (p !== buf.length) console.warn(`note: ${buf.length - p} trailing bytes ignored`);
  console.log(`de-indexed vertices: ${w}`);

  // --- build glTF ---
  const doc = new Document();
  const buffer = doc.createBuffer();
  const prim = doc.createPrimitive()
    .setAttribute('POSITION', doc.createAccessor().setType('VEC3').setArray(outPos).setBuffer(buffer))
    .setAttribute('TEXCOORD_0', doc.createAccessor().setType('VEC2').setArray(outUv).setBuffer(buffer))
    .setMode(4);
  const mesh = doc.createMesh('vase').addPrimitive(prim);
  const node = doc.createNode('vase').setMesh(mesh);
  doc.createScene().addChild(node);

  return doc;
}

(async () => {
  const doc = main();
  console.log('welding...');
  await doc.transform(weld({ tolerance: 0 }), dedup(), prune());
  const prim = doc.getRoot().listMeshes()[0].listPrimitives()[0];
  console.log(`after weld: ${prim.getAttribute('POSITION').getCount()} vertices, ` +
              `${prim.getIndices().getCount() / 3} triangles`);

  doc.createExtension(KHRDracoMeshCompression)
    .setRequired(true)
    .setEncoderOptions({ method: KHRDracoMeshCompression.EncoderMethod.EDGEBREAKER,
                         quantizationBits: { POSITION: 14, TEXCOORD_0: 14 } });

  const io = new NodeIO().registerExtensions([KHRDracoMeshCompression])
    .registerDependencies({ 'draco3d.encoder': await draco3d.createEncoderModule() });

  console.log('draco encoding (slow)...');
  await io.write(DST, doc);
  console.log('wrote', DST, (fs.statSync(DST).size / 1e6).toFixed(2), 'MB');
})();
