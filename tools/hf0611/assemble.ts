import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { apertureTapWeights } from '../../src/engine/optical/lensBlur.ts';
import { denseApertureKernel } from '../hf061/reference.ts';
import { crop, decodePng, encodePng, resizeNearest, sheet, type RgbaImage } from '../hf061/png.ts';

const gallery = resolve('.private/hf-06-1-1/gallery');
const representative = resolve('.private/hf-06-1-1/representative');
mkdirSync(representative, { recursive: true });
const read = (name: string) => decodePng(readFileSync(resolve(gallery, name)));
const write = (name: string, image: RgbaImage) => writeFileSync(resolve(representative, name), encodePng(image));

for (const id of ['grid', 'subject-grid', 'depth-grid', 'red-green-subject']) {
  const cells = ['original', 'hf05', 'hf061', 'corrected', 'custom', 'diff-off']
    .map(label => resizeNearest(read(`${id}-${label}.png`), 192, 144));
  write(`${id}.png`, sheet(cells, 3));
}
write('linear-grid.png', read('linear/grid-sheet.png'));
write('linear-energy.png', sheet(['equal-scene', 'equal-plate', 'equal-odd'].flatMap(id =>
  ['original', 'corrected', 'custom'].map(label =>
    crop(read(`${id}-${label}.png`), 96, 64, 64, 64))), 3));

const pointCells = [];
const tapCells = [];
for (const blades of [5, 6, 8, 9]) {
  const kernel = denseApertureKernel(26, blades, 0);
  const size = 64;
  const reference: RgbaImage = { width: size, height: size, data: new Uint8Array(size * size * 4) };
  const shift = (size >> 1) - (kernel.size >> 1);
  const peak = Math.max(...kernel.weights);
  for (let i = 3; i < reference.data.length; i += 4) reference.data[i] = 255;
  for (let y = 0; y < kernel.size; y++) for (let x = 0; x < kernel.size; x++) {
    const at = ((y + shift) * size + x + shift) * 4;
    const brightness = Math.round(255 * kernel.weights[y * kernel.size + x] / peak);
    reference.data.fill(brightness, at, at + 3);
  }
  const variants = ['hf05', 'hf061', 'corrected'].map(label => {
    const frame = read(`impulse-${blades}-${label}.png`);
    const region = crop(frame, (frame.width >> 1) - (size >> 1), (frame.height >> 1) - (size >> 1), size, size);
    for (let i = 0; i < region.data.length; i++) {
      if (i % 4 !== 3) region.data[i] = Math.min(255, region.data[i] * 32);
    }
    return region;
  });
  pointCells.push(reference, ...variants);
  const distribution = Uint8Array.from(reference.data, (value, i) => i % 4 === 3 ? 255 : value * 0.25);
  for (const tap of apertureTapWeights({ blades, rotation: 0, roundness: 0 }, 64)) {
    const x = Math.round(32 + tap.offset.x * 26);
    const y = Math.round(32 + tap.offset.y * 26);
    distribution.set([246, 192, 66, 255], (y * size + x) * 4);
  }
  tapCells.push({ ...reference, data: distribution });
}
write('bokeh-impulses.png', sheet(pointCells, 4));
write('psf-distribution.png', sheet(tapCells, 4));
