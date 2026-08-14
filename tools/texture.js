// Recompress the UV atlas out of 21 MB of lossless RGBA PNG into the two
// formats the viewer actually requests: WebP, with a JPEG fallback.
//
// The alpha channel is dropped rather than flattened. MeshBasicMaterial is
// opaque here, so alpha was never sampled, which makes removeAlpha() a
// pixel-identical transform of what the viewer was already showing.
//
//   node tools/texture.js
const path = require('path');
const sharp = require('sharp');

const MODELS = path.join(__dirname, '..', 'models');
const SRC = path.join(MODELS, 'texture.png');

(async () => {
  await sharp(SRC).removeAlpha()
    .webp({ quality: 82, effort: 6 })
    .toFile(path.join(MODELS, 'texture.webp'));

  await sharp(SRC).removeAlpha()
    .jpeg({ quality: 88, mozjpeg: true, chromaSubsampling: '4:4:4' })
    .toFile(path.join(MODELS, 'texture.jpg'));

  console.log('wrote texture.webp and texture.jpg');
})();
