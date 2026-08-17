/**
 * 5.0：canonical normalized types 提升到 src/runtime/types.ts（Chat Runtime 为核心层，External 是 adapter）。
 * 本文件仅 re-export 以保 4.9 既有调用方（adapter / tests）兼容；新代码直接 import src/runtime。
 */
export * from '../runtime/types.js';
