/**
 * How much of the city to hold at once.
 *
 * A desktop holds everything within 800 m in full detail and a ring of
 * distant tiles beyond - 1.3-1.6 GB in all while a game streams through the
 * city (scripts/games-bench.ts). A phone's browser gets nowhere near that:
 * iOS reloads the tab, and with it the game, long before. Nor does an old
 * desktop. So a phone - a coarse pointer - or a weak computer runs on a
 * smaller budget: full detail close by only, a shorter distant ring hidden in
 * nearer fog, the cover mask at half size and fewer pixels. `?quality=low`
 * or `?quality=high` picks one by hand. See docs/performance.md.
 */

export type Tier = 'high' | 'low';

/** A computer that would struggle with the desktop budget: little memory or
 *  few cores, as far as the browser tells (deviceMemory is Chromium's only,
 *  and says 8 for anything more), or WebGL drawn in software. */
function weak(): boolean {
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  if (memory !== undefined && memory <= 4) return true;
  if (navigator.hardwareConcurrency > 0 && navigator.hardwareConcurrency <= 4) return true;
  try {
    const gl = document.createElement('canvas').getContext('webgl2');
    if (!gl) return true;
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    const renderer = info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : '';
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return /swiftshader|llvmpipe|softpipe|software|basic render/i.test(renderer);
  } catch {
    return false;
  }
}

function choose(): Tier {
  const q = new URLSearchParams(location.search).get('quality');
  if (q === 'low' || q === 'high') return q;
  return matchMedia('(pointer: coarse)').matches || weak() ? 'low' : 'high';
}

const tier: Tier = choose();
export const LOW = tier === 'low';
