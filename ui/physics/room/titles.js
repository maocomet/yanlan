import { CanvasTexture, DoubleSide, Float32BufferAttribute, MeshBasicMaterial, SRGBColorSpace } from 'three';
import { patch } from './paper.js';

const tile = 256, columns = 4, rows = 3;
const font = '"Noto Serif CJK SC","Songti SC","STSong","SimSun",Georgia,serif';
const segments = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const words = new Intl.Segmenter(undefined, { granularity: 'word' });
const letters = text => Array.from(segments.segment(text), part => part.segment);

function titleRows(ctx, title, width) {
  const lines = [''];
  for (const {segment} of words.segment(title)) {
    const parts = ctx.measureText(segment).width > width ? letters(segment) : [segment];
    for (const part of parts) {
      const last = lines.at(-1);
      if (last && ctx.measureText(last + part).width > width) {
        if (part.trim()) lines.push(part.trimStart());
      } else lines[lines.length - 1] += last ? part : part.trimStart();
    }
  }
  return lines;
}

function drawSpine(ctx, title, kind) {
  ctx.strokeRect(5, 12, 62, 232);
  if (kind === 'import') {
    ctx.font = '26px ' + font;
    ctx.fillText('+', 36, 35);
  }
  if (/\p{Script=Han}/u.test(title)) {
    const chars = letters(title.replace(/\s/g, ''));
    const length = chars.length > 9 ? 9 : chars.length;
    const lines = chars.length > 18 ? [...chars.slice(0, 17), '…'] : chars;
    const size = Math.min(31, chars.length > 9 ? 22 : Math.floor(184 / length));
    ctx.font = size + 'px ' + font;
    const gap = size + 2;
    const start = (tile - Math.min(length, lines.length) * gap) / 2 + gap / 2 + (kind === 'import' ? 12 : 0);
    lines.forEach((letter, i) => ctx.fillText(letter, lines.length > 9 ? (i < 9 ? 48 : 23) : 36, start + (i % length) * gap));
  } else {
    ctx.save();
    ctx.translate(36, 128);
    ctx.rotate(-Math.PI / 2);
    ctx.font = '24px ' + font;
    const lines = titleRows(ctx, title, 210);
    lines.slice(0, 2).forEach((line, i) => ctx.fillText(i === 1 && lines.length > 2 ? line.slice(0, -1) + '…' : line,
      0, (i - (Math.min(lines.length, 2) - 1) / 2) * 26, 210));
    ctx.restore();
  }
}

function drawCover(ctx, { title, kind, author, has_cover }) {
  ctx.strokeRect(82, 10, 164, 236);
  ctx.strokeRect(87, 15, 154, 226);
  ctx.font = '28px ' + font;
  const titleText = kind === 'import' ? '+ ' + title : title;
  let text = titleRows(ctx, titleText, 135);
  let size = 28;
  while (text.length * (size + 4) > 150 && size > 8) {
    ctx.font = --size + 'px ' + font;
    text = titleRows(ctx, titleText, 135);
  }
  const visible = Math.min(text.length, Math.floor(165 / (size + 4)));
  text.slice(0, visible).forEach((line, i) => ctx.fillText(i === visible - 1 && text.length > visible ? line.trimEnd() + '…' : line,
    164, 117 + (i - (visible - 1) / 2) * (size + 4), 135));
  if (has_cover && text.length <= 3) {
    ctx.beginPath();
    ctx.moveTo(146,44); ctx.lineTo(155,34); ctx.lineTo(163,42);
    ctx.lineTo(173,30); ctx.lineTo(182,44); ctx.closePath(); ctx.stroke();
  }
  if (author) {
    ctx.font = '13px ' + font;
    ctx.fillText(author, 164, 216, 132);
  }
}

function plate(entry, light, cache) {
  const key = JSON.stringify([entry.title, entry.kind, entry.author, entry.has_cover, light]);
  if (cache.has(key)) {
    const canvas = cache.get(key);
    cache.delete(key);
    cache.set(key,canvas);
    return canvas;
  }
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = tile;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = light ? '#efebdf' : '#090909';
  ctx.fillRect(0,0,tile,tile);
  ctx.fillStyle = ctx.strokeStyle = light ? '#090909' : '#efebdf';
  ctx.lineWidth = 2;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  drawSpine(ctx,entry.title,entry.kind);
  drawCover(ctx,entry);
  cache.set(key,canvas);
  if (cache.size > 18) cache.delete(cache.keys().next().value);
  return canvas;
}

export function makeTitles(entries, cache) {
  const canvas = document.createElement('canvas');
  canvas.width = columns * tile;
  canvas.height = rows * tile;
  const ctx = canvas.getContext('2d');
  for (const { entry, slot } of entries) {
    const light = slot % 4 === 2 || entry.kind === 'record';
    ctx.drawImage(plate(entry,light,cache),slot % columns * tile,Math.floor(slot / columns) * tile);
  }
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.anisotropy = 4;
  const material = new MeshBasicMaterial({ map: texture, side: DoubleSide });
  return { material, dispose() { material.dispose(); texture.dispose(); } };
}

export function titlePatch(parent, material, slot, spine) {
  const part = patch(parent, material);
  const geometry = part.mesh.geometry;
  const points = geometry.getAttribute('studyPaper');
  const uv = [];
  const x = slot % columns * tile, y = Math.floor(slot / columns) * tile;
  for (let i = 0; i < points.count; i++) {
    const u = points.getX(i), v = points.getY(i);
    uv.push((x + (spine ? 1 + (1 - u) * 70 : 75 + u * 179)) / (columns * tile),
      1 - (y + 1 + (1 - v) * 254) / (rows * tile));
  }
  geometry.setAttribute('uv', new Float32BufferAttribute(uv, 2));
  return part;
}
