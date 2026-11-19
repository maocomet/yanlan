import { parseDocument } from 'htmlparser2';
import type { ChildNode, Element, Text } from 'domhandler';
import { AppError } from '../errors/AppError.js';
import { detectImageType, parseImageDimensions, type AllowedImageType, type ImageDimensions } from '../avatar/mime.js';

export const ALLOWED_STICKER_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/svg+xml',
] as const;

export type AllowedStickerType = (typeof ALLOWED_STICKER_TYPES)[number];

export const STICKER_MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
export const STICKER_MAX_SVG_BYTES = 512 * 1024;
export const STICKER_MAX_DIMENSION = 4096;
export const STICKER_MAX_PIXELS = 16_777_216;

export interface ValidatedStickerImage {
  mimeType: AllowedStickerType;
  bytes: Buffer;
  width: number;
  height: number;
}

const ALLOWED_SVG_TAGS = new Set([
  'svg',
  'g',
  'path',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'rect',
  'defs',
  'linearGradient',
  'radialGradient',
  'stop',
  'clipPath',
  'mask',
  'pattern',
  'symbol',
  'use',
  'title',
  'desc',
  'text',
  'tspan',
]);

const ALLOWED_SVG_ATTRS = new Set([
  'id',
  'viewBox',
  'width',
  'height',
  'xmlns',
  'preserveAspectRatio',
  'd',
  'fill',
  'fill-rule',
  'fill-opacity',
  'stroke',
  'stroke-width',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-dasharray',
  'stroke-dashoffset',
  'stroke-miterlimit',
  'stroke-opacity',
  'opacity',
  'transform',
  'cx',
  'cy',
  'r',
  'rx',
  'ry',
  'x',
  'y',
  'x1',
  'y1',
  'x2',
  'y2',
  'dx',
  'dy',
  'points',
  'offset',
  'stop-color',
  'stop-opacity',
  'gradientUnits',
  'gradientTransform',
  'spreadMethod',
  'fx',
  'fy',
  'fr',
  'clip-path',
  'clip-rule',
  'mask',
  'maskUnits',
  'maskContentUnits',
  'patternUnits',
  'patternContentUnits',
  'patternTransform',
  'text-anchor',
  'dominant-baseline',
  'font-size',
  'font-family',
  'font-weight',
  'letter-spacing',
  'href',
  'xlink:href',
  'style',
]);

const SAFE_LOCAL_REF_RE = /^#[A-Za-z0-9_.-]+$/;
const SAFE_LOCAL_URL_REF_RE = /^url\(\s*#[A-Za-z0-9_.-]+\s*\)$/i;

function fail(userMessage: string, detail?: string): never {
  throw new AppError('validation_error', {
    message: detail ?? userMessage,
    userMessage,
  });
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function sanitizeSvgStyleAttr(rawStyle: string): string {
  const cleaned = rawStyle
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ');
  const safeDecls: string[] = [];
  for (const part of cleaned.split(';')) {
    const idx = part.indexOf(':');
    if (idx <= 0) continue;
    const prop = part.slice(0, idx).trim().toLowerCase();
    const val = part.slice(idx + 1).trim();
    if (!/^[a-z-]+$/.test(prop) || !val) continue;
    if (prop === 'behavior' || prop === '-moz-binding') continue;
    if (/(?:expression|javascript:|vbscript:|data:|@import|https?:|\/\/)/i.test(val)) continue;
    if (/url\s*\(/i.test(val) && !SAFE_LOCAL_URL_REF_RE.test(val)) continue;
    safeDecls.push(`${prop}:${val}`);
  }
  return safeDecls.join(';');
}

function sanitizeSvgAttributeValue(name: string, rawValue: string): string | null {
  const value = rawValue.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (!value) return null;
  const lowerName = name.toLowerCase();
  if (lowerName.startsWith('on')) return null;

  if (lowerName === 'href' || lowerName === 'xlink:href') {
    return SAFE_LOCAL_REF_RE.test(value) ? value : null;
  }
  if (lowerName === 'style') {
    const cleanStyle = sanitizeSvgStyleAttr(value);
    return cleanStyle ? cleanStyle : null;
  }
  if (/(?:javascript:|vbscript:|data:|https?:|\/\/)/i.test(value)) {
    return null;
  }
  if (/url\s*\(/i.test(value)) {
    return SAFE_LOCAL_URL_REF_RE.test(value) ? value : null;
  }
  return value;
}

function parseSvgNumericDimension(raw: string | undefined): number | null {
  if (!raw) return null;
  const match = /^(\d+(?:\.\d+)?)\s*(?:px)?$/i.exec(raw.trim());
  if (!match) return null;
  const num = Math.round(Number(match[1]));
  return Number.isFinite(num) && num > 0 ? num : null;
}

function extractSvgDimensions(root: Element): ImageDimensions {
  let width = parseSvgNumericDimension(root.attribs?.width);
  let height = parseSvgNumericDimension(root.attribs?.height);
  const viewBox = root.attribs?.viewBox || root.attribs?.viewbox;
  if ((!width || !height) && viewBox) {
    const parts = viewBox
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (parts.length === 4 && parts.every((n) => Number.isFinite(n))) {
      const vbW = Math.round(parts[2]!);
      const vbH = Math.round(parts[3]!);
      if (vbW > 0 && vbH > 0) {
        width = width || vbW;
        height = height || vbH;
      }
    }
  }
  width = width || 128;
  height = height || 128;
  if (width < 1 || height < 1 || width > STICKER_MAX_DIMENSION || height > STICKER_MAX_DIMENSION) {
    fail(`SVG 尺寸超出允许范围（最大 ${STICKER_MAX_DIMENSION}×${STICKER_MAX_DIMENSION}）`);
  }
  return { width, height };
}

function serializeSafeSvgNode(node: ChildNode, depth = 0): string {
  if (depth > 32) return '';
  if (node.type === 'text') {
    return escapeXmlText((node as Text).data || '');
  }
  if (node.type !== 'tag') return '';

  const el = node as Element;
  const rawName = el.name;
  // Match canonical case-sensitive SVG tag name (e.g. linearGradient, clipPath)
  const canonicalTag = [...ALLOWED_SVG_TAGS].find((t) => t.toLowerCase() === rawName.toLowerCase());
  if (!canonicalTag) {
    return '';
  }

  const attrs: string[] = [];
  const seenAttrs = new Set<string>();
  const rawAttribs = el.attribs || {};

  if (canonicalTag === 'svg') {
    attrs.push('xmlns="http://www.w3.org/2000/svg"');
    seenAttrs.add('xmlns');
  }

  for (const [attrName, attrVal] of Object.entries(rawAttribs)) {
    const canonicalAttr = [...ALLOWED_SVG_ATTRS].find((a) => a.toLowerCase() === attrName.toLowerCase());
    if (!canonicalAttr || seenAttrs.has(canonicalAttr.toLowerCase())) continue;
    // Only allow href/xlink:href on <use> or gradient elements, and only for local #id
    if (
      (canonicalAttr === 'href' || canonicalAttr === 'xlink:href') &&
      !['use', 'linearGradient', 'radialGradient', 'pattern'].includes(canonicalTag)
    ) {
      continue;
    }
    const cleanVal = sanitizeSvgAttributeValue(canonicalAttr, attrVal);
    if (cleanVal === null) continue;
    seenAttrs.add(canonicalAttr.toLowerCase());
    attrs.push(`${canonicalAttr}="${escapeXmlAttr(cleanVal)}"`);
  }

  const attrStr = attrs.length > 0 ? ' ' + attrs.join(' ') : '';
  const childrenAllowed = canonicalTag !== 'path' && canonicalTag !== 'line' && canonicalTag !== 'stop';
  if (!childrenAllowed || !el.children || el.children.length === 0) {
    return `<${canonicalTag}${attrStr}/>`;
  }

  const isTextTag = canonicalTag === 'text' || canonicalTag === 'tspan' || canonicalTag === 'title' || canonicalTag === 'desc';
  const childParts: string[] = [];
  for (const child of el.children) {
    if (child.type === 'text' && !isTextTag) continue;
    const serialized = serializeSafeSvgNode(child, depth + 1);
    if (serialized) childParts.push(serialized);
  }

  if (childParts.length === 0) {
    return `<${canonicalTag}${attrStr}/>`;
  }
  return `<${canonicalTag}${attrStr}>${childParts.join('')}</${canonicalTag}>`;
}

export function sanitizeSvgSticker(buffer: Buffer): ValidatedStickerImage {
  if (buffer.length === 0) fail('SVG 文件不能为空');
  if (buffer.length > STICKER_MAX_SVG_BYTES) {
    fail('SVG 表情文件不能超过 512 KiB');
  }
  if (buffer.includes(0x00)) {
    fail('SVG 文件包含非法二进制字节');
  }

  const text = buffer.toString('utf8').trim();
  if (!text || !/<svg[\s>]/i.test(text)) {
    fail('不是有效的 SVG 图片文件');
  }
  // Strict XXE / entity expansion protection
  if (/<!ENTITY\b/i.test(text) || /<!DOCTYPE\b[^>]*\[/i.test(text)) {
    fail('SVG 包含不安全的 XML 实体声明，已拒绝');
  }

  const doc = parseDocument(text, { xmlMode: true, recognizeSelfClosing: true });
  const elementChildren = (doc.children || []).filter((c): c is Element => c.type === 'tag');
  if (elementChildren.length !== 1 || elementChildren[0]!.name.toLowerCase() !== 'svg') {
    fail('SVG 根节点必须为单一 <svg> 元素');
  }

  const rootSvg = elementChildren[0]!;
  const dims = extractSvgDimensions(rootSvg);
  if (!rootSvg.attribs?.viewBox && !rootSvg.attribs?.viewbox) {
    rootSvg.attribs = { ...rootSvg.attribs, viewBox: `0 0 ${dims.width} ${dims.height}` };
  }
  if (!rootSvg.attribs?.width) {
    rootSvg.attribs = { ...rootSvg.attribs, width: String(dims.width) };
  }
  if (!rootSvg.attribs?.height) {
    rootSvg.attribs = { ...rootSvg.attribs, height: String(dims.height) };
  }

  const sanitizedXml = serializeSafeSvgNode(rootSvg, 0);
  if (!sanitizedXml || !sanitizedXml.startsWith('<svg ')) {
    fail('SVG 净化后无可展示图形内容');
  }

  return {
    mimeType: 'image/svg+xml',
    bytes: Buffer.from(sanitizedXml, 'utf8'),
    width: dims.width,
    height: dims.height,
  };
}

function looksLikeSvgCandidate(buffer: Buffer, declaredMime?: string, originalName?: string): boolean {
  if (declaredMime?.toLowerCase().includes('svg') || /\.svg$/i.test(originalName || '')) {
    return true;
  }
  const head = buffer.subarray(0, Math.min(buffer.length, 512)).toString('utf8').trimStart();
  return head.startsWith('<svg') || (head.startsWith('<?xml') && /<svg[\s>]/i.test(head));
}

/**
 * Validates and sanitizes an uploaded sticker image (PNG, JPEG, GIF, WebP, or SVG).
 * Verifies magic bytes / XML structure, pixel bounds, and strips any active content from SVG.
 */
export function validateAndSanitizeStickerUpload(
  buffer: Buffer,
  declaredMime?: string,
  originalName?: string,
): ValidatedStickerImage {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    fail('表情文件不能为空');
  }
  if (buffer.length > STICKER_MAX_UPLOAD_BYTES) {
    fail('表情文件超过 4 MiB 上限，请缩小后重试');
  }

  const detectedRaster: AllowedImageType | undefined = detectImageType(buffer);
  if (detectedRaster !== undefined) {
    // Reject if caller explicitly claimed SVG for a raster or vice versa? Wait: browsers sometimes omit or normalize JPEG/PNG mime.
    // Always use the magic-byte detected raster MIME type.
    const dims = parseImageDimensions(buffer, detectedRaster);
    if (
      dims.width < 1 ||
      dims.height < 1 ||
      dims.width > STICKER_MAX_DIMENSION ||
      dims.height > STICKER_MAX_DIMENSION ||
      dims.width * dims.height > STICKER_MAX_PIXELS
    ) {
      fail(`表情图片像素尺寸超出限制（最大 ${STICKER_MAX_DIMENSION}×${STICKER_MAX_DIMENSION}）`);
    }
    return {
      mimeType: detectedRaster,
      bytes: buffer,
      width: dims.width,
      height: dims.height,
    };
  }

  if (looksLikeSvgCandidate(buffer, declaredMime, originalName)) {
    return sanitizeSvgSticker(buffer);
  }

  fail('不支持的表情格式，请上传 PNG、JPEG、GIF、SVG 或 WebP 图片');
}
