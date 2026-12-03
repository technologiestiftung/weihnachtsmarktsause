import * as THREE from 'three';

/*
 * Keeping memory within what a phone browser tab gets (~1-1.5 GB in all).
 *
 * three.js keeps the CPU copy of every texture and mesh after uploading it,
 * which for a static city is dead weight; and each tile's buildings.glb
 * brings its own copies of the same two dozen OSM2World facade textures.
 * See docs/performance.md.
 */

/** Drop a static geometry's CPU arrays once they are on the GPU. Only for
 *  geometry nothing reads back: bounding volumes must be computed first. */
export function freeOnUpload(geo: THREE.BufferGeometry, keepIndex = false): void {
  const free = function (this: { array: unknown }) { this.array = null; };
  for (const a of Object.values(geo.attributes)) (a as THREE.BufferAttribute).onUpload(free);
  if (geo.index && !keepIndex) geo.index.onUpload(free);
}

/** Close a texture's decoded ImageBitmap once it is on the GPU. Its size is
 *  kept in userData.size - a closed bitmap reports 0 x 0 - for measuring. */
export function closeOnUpload(tex: THREE.Texture): void {
  tex.onUpdate = () => {
    const img = tex.image as ImageBitmap | undefined;
    if (img && typeof img.close === 'function') {
      tex.userData.size = [img.width, img.height];
      img.close();
    }
  };
}

/**
 * Textures that are the same in every tile, counted by the tiles using them.
 * OSM2World names its materials after what they are (BRICK, Windows_..., ...),
 * so a material name, a slot and a size identify a texture across tiles.
 */
class SharedTextures {
  private readonly byKey = new Map<string, THREE.Texture>();
  /** References per texture, not per key: one texture can sit under several
   *  keys (one glTF texture in materials of different names). */
  private readonly refs = new Map<THREE.Texture, number>();

  /** The shared copy of `tex`. The caller holds a reference until it calls
   *  release(key), and frees `tex` itself if nothing uses it any more (see
   *  shareMaterialTextures). */
  take(key: string, tex: THREE.Texture): THREE.Texture {
    let t = this.byKey.get(key);
    if (!t) {
      t = tex;
      this.byKey.set(key, t);
      if (!this.refs.has(t)) closeOnUpload(t);
    }
    this.refs.set(t, (this.refs.get(t) ?? 0) + 1);
    return t;
  }

  release(key: string): void {
    const t = this.byKey.get(key);
    if (!t) return;
    const n = (this.refs.get(t) ?? 1) - 1;
    if (n > 0) {
      this.refs.set(t, n);
      return;
    }
    this.refs.delete(t);
    t.dispose();
    for (const [k, v] of this.byKey) if (v === t) this.byKey.delete(k);
  }

  has(tex: THREE.Texture): boolean {
    return this.refs.has(tex);
  }

  hasKey(key: string): boolean {
    return this.byKey.has(key);
  }

  get size(): number { return this.refs.size; }
}

export const sharedTextures = new SharedTextures();

const SLOTS = ['map', 'normalMap', 'roughnessMap', 'aoMap', 'metalnessMap', 'emissiveMap'] as const;

const keyOf = (std: THREE.MeshStandardMaterial, slot: string, w: number, h: number) =>
  `${std.name}|${slot}|${w}x${h}`;

/** Detail maps dropped from facades: see slimTextures. */
const DETAIL = ['normalMap', 'roughnessMap', 'metalnessMap', 'aoMap'] as const;

/** A dropped metal/roughness map's mean (G = roughness, B = metalness), by
 *  material name: the same in every tile, so measured once. */
const meanMR = new Map<string, [number, number]>();

async function meanOf(img: ImageBitmap): Promise<[number, number]> {
  const n = 4;
  const small = await createImageBitmap(img, { resizeWidth: n, resizeHeight: n, resizeQuality: 'high' });
  const ctx = new OffscreenCanvas(n, n).getContext('2d')!;
  ctx.drawImage(small, 0, 0);
  small.close();
  const px = ctx.getImageData(0, 0, n, n).data;
  let g = 0, b = 0;
  for (let i = 0; i < px.length; i += 4) { g += px[i + 1]; b += px[i + 2]; }
  return [g / (255 * n * n), b / (255 * n * n)];
}

/**
 * Slim a glTF file's facade materials before their textures are shared.
 *
 * The game is played at night, and the menu never draws the city: the
 * facades' normal and metal/roughness maps - two thirds of their textures -
 * do not show. They are dropped, the metal/roughness map's mean kept as plain
 * factors (glTF's factor is 1 under a map: without it, every facade would
 * turn to mirror-black metal). The colour maps - they carry the lit windows -
 * are scaled to at most `max` pixels on a side: OSM2World's come at 1,024 px,
 * 5.6 MB each on the GPU. A texture already shared at the smaller size is
 * left alone - the shared copy will replace it - so each is scaled once, not
 * once per tile.
 */
export async function slimTextures(mats: Iterable<THREE.Material>, max: number): Promise<void> {
  const seen = new Set<THREE.Texture>();
  const dropped = new Set<THREE.Texture>();
  const list = [...mats] as THREE.MeshStandardMaterial[];
  for (const std of list) {
    const mr = std.metalnessMap ?? std.roughnessMap;
    if (mr) {
      const key = std.name;
      let mean = key ? meanMR.get(key) : undefined;
      const img = mr.image as ImageBitmap | undefined;
      if (!mean && typeof ImageBitmap !== 'undefined' && img instanceof ImageBitmap) {
        try { mean = await meanOf(img); } catch { /* a guess below */ }
        if (mean && key) meanMR.set(key, mean);
      }
      // unmeasurable: matte stone, as most facades are
      const [rough, metal] = mean ?? [0.9, 0];
      if (std.roughnessMap) std.roughness *= rough;
      if (std.metalnessMap) std.metalness *= metal;
    }
    for (const slot of DETAIL) {
      const tex = std[slot];
      if (!tex) continue;
      dropped.add(tex);
      std[slot] = null;
    }
    std.needsUpdate = true;
  }
  // free what no material kept (a map can double as an emissive map)
  const kept = new Set<THREE.Texture>();
  for (const std of list) for (const slot of SLOTS) if (std[slot]) kept.add(std[slot]!);
  for (const tex of dropped) {
    if (kept.has(tex)) continue;
    (tex.image as ImageBitmap | undefined)?.close?.();
    tex.dispose();
  }
  for (const std of list) {
    for (const slot of SLOTS) {
      const tex = std[slot];
      if (!tex || seen.has(tex)) continue;
      seen.add(tex);
      const img = tex.image as ImageBitmap | undefined;
      if (typeof ImageBitmap === 'undefined' || !(img instanceof ImageBitmap)) continue;
      const k = max / Math.max(img.width, img.height);
      if (k >= 1) continue;
      const w = Math.max(1, Math.round(img.width * k)), h = Math.max(1, Math.round(img.height * k));
      // already shared at the smaller size: share as that, and the copy goes
      if (std.name && sharedTextures.hasKey(keyOf(std, slot, w, h))) {
        tex.userData.shareAs = [w, h];
        continue;
      }
      try {
        tex.image = await createImageBitmap(img, { resizeWidth: w, resizeHeight: h, resizeQuality: 'medium' });
        img.close();
        tex.needsUpdate = true;
      } catch { /* keep it full size */ }
    }
  }
}

/**
 * Point the textures of a set of glTF materials (one file's) at the shared
 * copies; returns the keys taken, to release when the materials go. Unnamed
 * materials keep theirs. Copies no material uses any more are freed - only
 * after all materials are done, since one texture can be in several.
 */
export function shareMaterialTextures(mats: Iterable<THREE.Material>): string[] {
  const keys: string[] = [];
  const before = new Set<THREE.Texture>();
  const list = [...mats] as THREE.MeshStandardMaterial[];
  for (const std of list) {
    for (const slot of SLOTS) {
      const tex = std[slot];
      if (!tex) continue;
      before.add(tex);
      if (!std.name) continue;
      const img = tex.image as { width?: number; height?: number } | undefined;
      const [w, h] = (tex.userData.shareAs as [number, number] | undefined) ?? [img?.width ?? 0, img?.height ?? 0];
      const key = keyOf(std, slot, w, h);
      std[slot] = sharedTextures.take(key, tex);
      keys.push(key);
    }
  }
  const after = new Set<THREE.Texture>();
  for (const std of list) for (const slot of SLOTS) if (std[slot]) after.add(std[slot]!);
  for (const tex of before) {
    if (after.has(tex)) continue;
    (tex.image as ImageBitmap | undefined)?.close?.();
    tex.dispose();
  }
  return keys;
}
