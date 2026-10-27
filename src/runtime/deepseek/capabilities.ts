/** Official Vision guide checked 2026-10-18. Never rewrite IDs or assume Pro/unknown models have vision. */
export function deepSeekSupportsImages(model: string | undefined): boolean {
  return model === 'deepseek-flash';
}
