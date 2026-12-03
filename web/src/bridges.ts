import * as THREE from 'three';
import { bridgeMaterial, type GroundTextures } from './materials';

/**
 * Bridge decks from pipeline/bridges.py.
 *
 * The terrain under a bridge is whatever runs beneath it - the river, the
 * tracks - so the deck is a slab of its own: a strip along the bridge at the
 * height the laser scan measured, paved like the street it carries.
 * Decks are also somewhere to stand: World asks them for the surface under
 * the player, so you can cross the Spree on foot and drive under a viaduct.
 */

export type DeckKind = 'road' | 'path' | 'rail';

interface DeckData {
  k: DeckKind;
  /** Slab thickness, metres. */
  t: number;
  /** Stations along the deck: x, z, deck height, width to the left and to
   *  the right of the line (world metres; left is (-dz, dx)). */
  p: [number, number, number, number, number][];
  /** Complete ALKIS/OSM surface; vertices are x, z, y in world metres. */
  mesh?: { v: [number, number, number][]; i: number[]; r: number[][]; rails?: number[][]; clip?: [number, number, number, number] };
  assembled?: boolean;
  name?: string;
  material?: string;
  structure?: string;
  railing?: string;
  covered?: boolean;
  axis?: [number, number];
}

/** A deck's walkable surface, flat: vertex k is v[3k..3k+2] = x, y, z. */
interface Surface { v: Float64Array; i: Uint32Array; rings: Uint32Array[] }
/** A pier or canopy outline, flat x, z pairs, between two heights. */
interface Solid { ring: Float64Array; low: number; high: number }
/** A deck as kept: its source mesh reduced to the clip box. */
type Deck = Omit<DeckData, 'mesh'> & { mesh?: { clip?: [number, number, number, number] } };

/** One set of mitred edges for rendering, collision and the ground mask:
 *  left, right per station, x, y, z each. */
function sections(d: Deck): number[] {
  const out: number[] = [];
  d.p.forEach(([x, z, y, left, right], i, p) => {
    const direction = (a: typeof p[number], b: typeof p[number]) => {
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
      return [(b[0] - a[0]) / length, (b[1] - a[1]) / length];
    };
    const before = direction(p[Math.max(0, i - 1)], p[i === 0 ? 1 : i]);
    const after = direction(p[i === p.length - 1 ? i - 1 : i], p[Math.min(p.length - 1, i + 1)]);
    const length = Math.hypot(before[0] + after[0], before[1] + after[1]);
    const dx = length > 1e-6 ? (before[0] + after[0]) / length : after[0];
    const dz = length > 1e-6 ? (before[1] + after[1]) / length : after[1];
    const miter = 1 / Math.max(0.5, dx * after[0] + dz * after[1]);
    out.push(x - dz * left * miter, y + LIFT[d.k], z + dx * left * miter,
             x + dz * right * miter, y + LIFT[d.k], z - dx * right * miter);
  });
  return out;
}

/** Barycentric height on precisely the triangles used by the visible top;
 *  a, b, c are vertex numbers in v. */
function triangleHeight(x: number, z: number, v: Float64Array, a: number, b: number, c: number): number | null {
  a *= 3; b *= 3; c *= 3;
  const ex = v[b] - v[a], ez = v[b + 2] - v[a + 2], fx = v[c] - v[a], fz = v[c + 2] - v[a + 2];
  const det = ex * fz - ez * fx;
  if (Math.abs(det) < 1e-9) return null;
  const u = ((x - v[a]) * fz - (z - v[a + 2]) * fx) / det;
  const w = (ex * (z - v[a + 2]) - ez * (x - v[a])) / det;
  return u >= -1e-8 && w >= -1e-8 && u + w <= 1 + 1e-8 ? v[a + 1] + u * (v[b + 1] - v[a + 1]) + w * (v[c + 1] - v[a + 1]) : null;
}

function edgeDistance2(x: number, z: number, v: Float64Array, a: number, b: number): number {
  a *= 3; b *= 3;
  const dx = v[b] - v[a], dz = v[b + 2] - v[a + 2];
  const f = Math.max(0, Math.min(1, ((x - v[a]) * dx + (z - v[a + 2]) * dz) / (dx * dx + dz * dz || 1)));
  return (x - v[a] - f * dx) ** 2 + (z - v[a + 2] - f * dz) ** 2;
}

/** A pier from the cadastre: its outline, from y0 up to the deck at y1. */
interface PierData { r: [number, number][]; y0: number; y1: number }
/** A canopy the cadastre has and OSM lacks: outline, roof height, thickness. */
interface RoofData { r: [number, number][]; y: number; t: number }

/** Coplanar decks side by side (a road and its separately mapped pavement)
 *  would flicker where they overlap; these lift them apart. */
const LIFT: Record<DeckKind, number> = { road: 0, rail: 0.015, path: 0.03 };
const CELL = 32;
/** A CELL-metre bucket's key; Berlin is far less than 2^15 cells across. */
const cellKey = (cx: number, cz: number) => (cx + 32768) * 65536 + (cz + 32768);
const cellAt = (x: number, z: number) => cellKey(Math.floor(x / CELL), Math.floor(z / CELL));
const NONE = new Int32Array(0);

/** Lists built per bucket, then frozen into typed arrays. */
function freeze(m: Map<number, number[]>): Map<number, Int32Array> {
  const out = new Map<number, Int32Array>();
  for (const [k, l] of m) out.set(k, Int32Array.from(l));
  return out;
}

export interface DeckHit {
  y: number;
  kind: DeckKind;
  /** Unit direction of the deck there. */
  dx: number;
  dz: number;
}

/*
 * Kept flat: a tile's decks and shorelines were over a million small arrays -
 * a vertex, a bucket entry, an edge each - 80 MB of heap for a desktop's view.
 */
export class Decks {
  private readonly decks: Deck[];
  private readonly surfaces: Surface[];
  private readonly piers: Solid[];
  private readonly roofs: Solid[];
  /** Triangles by CELL-metre bucket: deck, first index, ... */
  private readonly buckets: Map<number, Int32Array>;
  /** Outer edges by bucket: deck, vertex a, vertex b, ... */
  private readonly borders: Map<number, Int32Array>;
  private readonly solids = new Map<number, Solid[]>();

  constructor(data: { decks: DeckData[]; piers?: PierData[]; roofs?: RoofData[] }) {
    const ring = (r: [number, number][]) => Float64Array.from(r.flat());
    this.piers = (data.piers ?? []).map((p) => ({ ring: ring(p.r), low: p.y0, high: p.y1 }));
    this.roofs = (data.roofs ?? []).map((r) => ({ ring: ring(r.r), low: r.y - r.t, high: r.y }));
    // older files give one half width for both sides
    const decks = data.decks.map((d) => ({
      ...d, p: d.p.map((q) => (q.length >= 5 ? q : [q[0], q[1], q[2], q[3], q[3]]) as DeckData['p'][number])
        .filter((q, i, p) => q.every(Number.isFinite) && (i === 0 || Math.hypot(q[0] - p[i - 1][0], q[1] - p[i - 1][1]) > 1e-5)),
    })).filter((d) => d.p.length >= 2);
    this.surfaces = decks.map((d): Surface => {
      if (d.mesh) {
        const src = d.mesh.v, v = new Float64Array(src.length * 3), lift = LIFT[d.k];
        src.forEach(([x, z, y], k) => { v[k * 3] = x; v[k * 3 + 1] = y + lift; v[k * 3 + 2] = z; });
        return { v, i: Uint32Array.from(d.mesh.i), rings: d.mesh.r.map((r) => Uint32Array.from(r)) };
      }
      const v = Float64Array.from(sections(d)), n = v.length / 6;
      const i = new Uint32Array((n - 1) * 6);
      for (let s = 0; s + 1 < n; s++) {
        const k = s * 2;
        i.set([k, k + 2, k + 3, k, k + 3, k + 1], s * 6);
      }
      const outline: number[] = [];
      for (let s = 0; s < n; s++) outline.push(s * 2);
      for (let s = n - 1; s >= 0; s--) outline.push(s * 2 + 1);
      return { v, i, rings: [Uint32Array.from(outline)] };
    });
    // the source mesh is in the surfaces now: keep only its clip box
    this.decks = decks.map(({ mesh, ...d }) => (mesh ? { ...d, mesh: { clip: mesh.clip } } : d));

    const buckets = new Map<number, number[]>();
    this.surfaces.forEach(({ v, i: idx }, di) => {
      for (let i = 0; i + 2 < idx.length; i += 3) {
        const a = idx[i] * 3, b = idx[i + 1] * 3, c = idx[i + 2] * 3;
        const x0 = Math.min(v[a], v[b], v[c]), x1 = Math.max(v[a], v[b], v[c]);
        const z0 = Math.min(v[a + 2], v[b + 2], v[c + 2]), z1 = Math.max(v[a + 2], v[b + 2], v[c + 2]);
        for (let cx = Math.floor(x0 / CELL); cx <= Math.floor(x1 / CELL); cx++) {
          for (let cz = Math.floor(z0 / CELL); cz <= Math.floor(z1 / CELL); cz++) {
            const key = cellKey(cx, cz);
            let list = buckets.get(key);
            if (!list) buckets.set(key, list = []);
            list.push(di, i);
          }
        }
      }
    });
    this.buckets = freeze(buckets);
    // edges once every deck is in the buckets: a seam with another needs both
    const borders = new Map<number, number[]>();
    this.decks.forEach((d, di) => {
      const { v, rings } = this.surfaces[di];
      const last = v.length / 3 - 1;
      for (const ring of rings) {
        for (let i = 0; i < ring.length; i++) {
          const a = ring[i], b = ring[(i + 1) % ring.length];
          if (this.cutEdge(d, v, a, b)) continue;
          const ax = v[a * 3], az = v[a * 3 + 2], bx = v[b * 3], bz = v[b * 3 + 2];
          const edgeLength = Math.hypot(bx - ax, bz - az);
          if (!d.mesh) {
            const lo = Math.min(a, b), hi = Math.max(a, b);
            if ((lo === 0 && hi === 1) || (lo === last - 1 && hi === last)) continue;
          } else if (d.axis && edgeLength > 0 && Math.abs((bx - ax) * d.axis[0] + (bz - az) * d.axis[1]) / edgeLength < 0.55) {
            continue; // a landing, not a guardrail: do not inset it into a gap
          }
          if (this.seam(di, a, b)) continue;
          for (let x = Math.floor((Math.min(ax, bx) - 1) / CELL); x <= Math.floor((Math.max(ax, bx) + 1) / CELL); x++) {
            for (let z = Math.floor((Math.min(az, bz) - 1) / CELL); z <= Math.floor((Math.max(az, bz) + 1) / CELL); z++) {
              const key = cellKey(x, z);
              let list = borders.get(key);
              if (!list) borders.set(key, list = []);
              list.push(di, a, b);
            }
          }
        }
      }
    });
    this.borders = freeze(borders);
    for (const solid of [...this.piers, ...this.roofs]) {
      const r = solid.ring;
      if (r.length < 6) continue;
      let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
      for (let k = 0; k < r.length; k += 2) {
        x0 = Math.min(x0, r[k]); x1 = Math.max(x1, r[k]);
        z0 = Math.min(z0, r[k + 1]); z1 = Math.max(z1, r[k + 1]);
      }
      for (let x = Math.floor((x0 - 0.15) / CELL); x <= Math.floor((x1 + 0.15) / CELL); x++) {
        for (let z = Math.floor((z0 - 0.15) / CELL); z <= Math.floor((z1 + 0.15) / CELL); z++) {
          const key = cellKey(x, z);
          let list = this.solids.get(key);
          if (!list) this.solids.set(key, list = []);
          list.push(solid);
        }
      }
    }
  }

  /** Deck `di`'s surface, as the shorelines draw their bank tops from it. */
  surface(di: number): { v: Float64Array; i: Uint32Array } {
    return this.surfaces[di];
  }

  private cutEdge(d: Deck, v: Float64Array, a: number, b: number): boolean {
    const clip = d.mesh?.clip;
    if (!clip) return false;
    const ax = v[a * 3], az = v[a * 3 + 2], bx = v[b * 3], bz = v[b * 3 + 2];
    return (Math.abs(ax - clip[0]) < 0.002 && Math.abs(bx - clip[0]) < 0.002)
      || (Math.abs(ax - clip[2]) < 0.002 && Math.abs(bx - clip[2]) < 0.002)
      || (Math.abs(az - clip[1]) < 0.002 && Math.abs(bz - clip[1]) < 0.002)
      || (Math.abs(az - clip[3]) < 0.002 && Math.abs(bz - clip[3]) < 0.002);
  }

  /**
   * Does another deck of the same kind carry on past this edge, at its
   * level? Then it is a seam between two pieces of one road - Lutherbrücke's
   * approach is four - not a drop, and no reason to keep off it: inset from
   * every piece's own edges, a car found no lane through their overlap.
   */
  private seam(di: number, a: number, b: number): boolean {
    const v = this.surfaces[di].v;
    const ax = v[a * 3], ay = v[a * 3 + 1], az = v[a * 3 + 2];
    const dx = v[b * 3] - ax, dy = v[b * 3 + 1] - ay, dz = v[b * 3 + 2] - az;
    const l = Math.hypot(dx, dz);
    if (l < 1e-6) return false;
    const nx = -dz / l * 0.3, nz = dx / l * 0.3;
    const kind = this.decks[di].k;
    // at (x, z) within `near` of height y: this deck (self), or another of its kind
    const on = (x: number, z: number, self: boolean, y: number, near = 0.3) => {
      const list = this.buckets.get(cellAt(x, z)) ?? NONE;
      for (let k = 0; k < list.length; k += 2) {
        const dj = list[k], i = list[k + 1];
        if ((dj === di) !== self || this.decks[dj].k !== kind) continue;
        const s = this.surfaces[dj];
        const h = triangleHeight(x, z, s.v, s.i[i], s.i[i + 1], s.i[i + 2]);
        if (h !== null && Math.abs(h - y) < near) return true;
      }
      return false;
    };
    return [0.2, 0.5, 0.8].every((t) => {
      const x = ax + dx * t, z = az + dz * t, y = ay + dy * t;
      // a deck folded over itself, both carriageways in one piece: an edge
      // across its turn can lie a step off the surface on either side
      if (on(x + nx, z + nz, true, y, 1.0) && on(x - nx, z - nz, true, y, 1.0)) return true;
      const plus = on(x + nx, z + nz, true, y);
      return plus ? on(x - nx, z - nz, false, y) : on(x + nx, z + nz, false, y);
    });
  }

  /** Every deck over (x, z), at least `inset` metres in from its edges. */
  at(x: number, z: number, inset = 0): DeckHit[] {
    const out: DeckHit[] = [];
    const seen = new Set<number>();
    const key = cellAt(x, z);
    const blocked = new Set<number>();
    if (inset > 0) {
      const edges = this.borders.get(key) ?? NONE;
      for (let k = 0; k < edges.length; k += 3) {
        const di = edges[k];
        if (edgeDistance2(x, z, this.surfaces[di].v, edges[k + 1], edges[k + 2]) < inset * inset) blocked.add(di);
      }
    }
    const list = this.buckets.get(key) ?? NONE;
    for (let k = 0; k < list.length; k += 2) {
      const di = list[k], i = list[k + 1];
      if (seen.has(di)) continue;
      if (blocked.has(di)) continue;
      const d = this.decks[di];
      const s = this.surfaces[di];
      const y = triangleHeight(x, z, s.v, s.i[i], s.i[i + 1], s.i[i + 2]);
      if (y === null) continue;
      const segment = d.mesh ? 0 : Math.floor(i / 6);
      const [ax, az] = d.p[segment];
      const [bx, bz] = d.p[segment + 1];
      const ex = bx - ax, ez = bz - az;
      const l = Math.hypot(ex, ez);
      out.push({ y, kind: d.k, dx: d.axis?.[0] ?? ex / l, dz: d.axis?.[1] ?? ez / l });
      seen.add(di);
    }
    return out;
  }

  /** Slabs, piers and canopies are volumes; space beneath them stays open. */
  blocksCamera(x: number, y: number, z: number): boolean {
    const skin = 0.15;
    const key = cellAt(x, z);
    const list = this.buckets.get(key) ?? NONE;
    for (let k = 0; k < list.length; k += 2) {
      const di = list[k], i = list[k + 1];
      const s = this.surfaces[di];
      const top = triangleHeight(x, z, s.v, s.i[i], s.i[i + 1], s.i[i + 2]);
      if (top !== null && y >= top - this.decks[di].t - skin && y <= top + skin) return true;
    }
    for (const solid of this.solids.get(key) ?? []) {
      if (y < solid.low - skin || y > solid.high + skin) continue;
      const r = solid.ring, n = r.length / 2;
      let inside = false;
      for (let i = 0, j = n - 1; i < n; j = i++) {
        const ax = r[j * 2], az = r[j * 2 + 1], bx = r[i * 2], bz = r[i * 2 + 1];
        const dx = bx - ax, dz = bz - az;
        const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz || 1)));
        if ((x - ax - dx * t) ** 2 + (z - az - dz * t) ** 2 < skin * skin) return true;
        if ((az > z) !== (bz > z) && x < ax + (z - az) * dx / dz) inside = !inside;
      }
      if (inside) return true;
    }
    return false;
  }

  /**
   * One mesh for all decks of a tile, positioned relative to (ox, oz): top,
   * underside, both sides and the two ends of each slab.
   */
  mesh(ox: number, oz: number, ground?: GroundTextures): THREE.Mesh {
    const pos: number[] = [];
    const idx: number[] = [];
    const colors: number[] = [], types: number[] = [];
    let tint = new THREE.Color(0x969184), type = 0;
    const vertex = (p: number[]) => {
      pos.push(...p);
      colors.push(tint.r, tint.g, tint.b);
      types.push(type);
    };
    const quad = (a: number[], b: number[], c: number[], d: number[]) => {
      const k = pos.length / 3;
      for (const p of [a, b, c, d]) vertex(p);
      idx.push(k, k + 1, k + 2, k, k + 2, k + 3);
    };
    for (const [di, d] of this.decks.entries()) {
      const s = this.surfaces[di], v = s.v, n = v.length / 3;
      const local = (k: number) => [v[k * 3] - ox, v[k * 3 + 1], v[k * 3 + 2] - oz];
      tint = new THREE.Color(0xffffff);
      type = d.k === 'road' ? 1 : d.k === 'path' ? 2 : 3;
      const start = pos.length / 3;
      for (let k = 0; k < n; k++) vertex(local(k));
      for (const i of s.i) idx.push(start + i);
      tint = new THREE.Color(d.material === 'brick' ? 0x8e6850 : d.material === 'steel' || d.k === 'rail' ? 0x64716f : 0x969184);
      type = d.material === 'steel' || d.k === 'rail' ? 4 : 0;
      const down = (p: number[]) => [p[0], p[1] - d.t, p[2]];
      const bottom = pos.length / 3;
      for (let k = 0; k < n; k++) vertex(down(local(k)));
      for (let i = 0; i < s.i.length; i += 3) idx.push(bottom + s.i[i], bottom + s.i[i + 2], bottom + s.i[i + 1]);
      for (const ring of s.rings) {
        // The outer ring is wound clockwise in x/z; holes counterclockwise.
        // Orient by the triangle interior rather than trusting source winding.
        for (let i = 0; i < ring.length; i++) {
          const ia = ring[i], ib = ring[(i + 1) % ring.length];
          if (this.cutEdge(d, v, ia, ib)) continue;
          const a = [v[ia * 3], v[ia * 3 + 1], v[ia * 3 + 2]], b = [v[ib * 3], v[ib * 3 + 1], v[ib * 3 + 2]];
          const length = Math.hypot(b[0] - a[0], b[2] - a[2]);
          if (length < 1e-6) continue;
          const mx = (a[0] + b[0]) / 2, mz = (a[2] + b[2]) / 2;
          const nx = -(b[2] - a[2]) / length, nz = (b[0] - a[0]) / length;
          const insideLeft = this.at(mx + nx * 0.02, mz + nz * 0.02).some((h) => Math.abs(h.y - (a[1] + b[1]) / 2) < 0.1);
          const l = local(ia), r = local(ib);
          if (insideLeft) quad(l, r, down(r), down(l));
          else quad(r, l, down(l), down(r));
        }
      }
      // railings were modelled too: posts and three rails each, 12 triangles a
      // beam - more than the rest of a city's bridges together, and invisible
      // from the sleigh at night
    }
    // piers and canopy roofs: outlines raised into prisms, top and bottom
    // triangulated, sides as quads
    const prism = (ring: Float64Array, y0: number, y1: number, roof = false) => {
      tint = new THREE.Color(0x969184); type = 0;
      let r = Array.from({ length: ring.length / 2 }, (_, k) => new THREE.Vector2(ring[k * 2] - ox, ring[k * 2 + 1] - oz));
      // some outlines come closed, first point repeated; triangulateShape
      // drops that point from r itself, and the sides below would run past it
      if (r.length > 1 && r[0].equals(r[r.length - 1])) r.pop();
      if (r.length < 3) return;
      // wound so that the top faces up: clockwise in x/z seen from above
      if (THREE.ShapeUtils.isClockWise(r)) r = r.reverse();
      const k = pos.length / 3;
      if (roof) { tint = new THREE.Color(0xffffff); type = 3; }
      for (const p of r) vertex([p.x, y1, p.y]);
      tint = new THREE.Color(0x969184); type = 0;
      for (const p of r) vertex([p.x, y0, p.y]);
      const n = r.length;
      for (const [a, b, c] of THREE.ShapeUtils.triangulateShape(r, [])) {
        idx.push(k + a, k + c, k + b);              // top
        idx.push(k + n + a, k + n + b, k + n + c);  // bottom
      }
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        quad([r[i].x, y1, r[i].y], [r[j].x, y1, r[j].y], [r[j].x, y0, r[j].y], [r[i].x, y0, r[i].y]);
      }
    };
    for (const p of this.piers) prism(p.ring, p.low, p.high);
    for (const f of this.roofs) prism(f.ring, f.low, f.high, true);
    // Compact: tints and surface types in bytes, the shared vertices kept
    // indexed. A slab's edges are hard, so the material shades each face
    // flat from screen-space derivatives - the same normals the unindexed
    // copy with face normals had, at a quarter of the memory.
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(Uint8Array.from(colors, (c) => Math.round(c * 255)), 3, true));
    geo.setAttribute('surfaceType', new THREE.BufferAttribute(Uint8Array.from(types), 1));
    geo.setIndex(idx);
    geo.computeBoundingSphere();
    const mesh = new THREE.Mesh(geo, bridgeMaterial(ground, true));
    mesh.name = 'bridges';
    return mesh;
  }
}
