import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { Decks } from './bridges';
import { Shorelines, type ShoreData } from './shorelines';
import { WaterField, waterMaterial, waterMesh } from './water';
import { breathe, upload } from './frames';
import { freeOnUpload, shareMaterialTextures, sharedTextures, slimTextures } from './memory';
import type { CoverJob, Raster } from './mapworker';

/** Part of every URL into the bucket. Raise it when files there change in place
 *  (new headers, same bytes): a browser may otherwise keep a broken copy, as
 *  the server answers "not modified" without the new headers. 2: 26 Nov 2026,
 *  gzip files given their Content-Encoding. */
export const CACHE = 2;
import { TerrainField, parseTrees, type Tree } from './tiles';
import { bridgeMaterial, crownMaterial, litWindows, terrainMaterial, trunkMaterial,
         type GroundKind, type GroundTextures } from './materials';

/** Reads plain and meshopt-compressed glTF (EXT_meshopt_compression). */
const gltfLoader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);

interface GltfJson {
  images?: { uri?: string; bufferView?: number; extras?: { small?: string } }[];
  materials?: {
    pbrMetallicRoughness?: { metallicRoughnessTexture?: unknown; roughnessFactor?: number; metallicFactor?: number };
    normalTexture?: unknown;
    occlusionTexture?: unknown;
    extras?: { mrMean?: [number, number] };
  }[];
}

/**
 * Facades as the game draws them, before GLTFLoader sees the file.
 *
 * Newer builds keep the facade images out of buildings.glb, in shared files
 * (textures/, immutable), with a 512 px copy of every colour map
 * (images[].extras.small) and each metal/roughness map's mean
 * (materials[].extras.mrMean = [roughness, metalness]). The JSON chunk is
 * rewritten to what slimTextures() (memory.ts) would leave: no normal,
 * occlusion or metal/roughness maps - their means as factors instead - and
 * the colour maps at 512 px. GLTFLoader fetches only images a material
 * still uses, so the full-size files are never downloaded.
 *
 * A file that still embeds its images is returned as it is; slimTextures()
 * does the same work on it after loading.
 */
export function slimGlb(buf: ArrayBuffer): ArrayBuffer {
  const view = new DataView(buf);
  if (buf.byteLength < 20 || view.getUint32(0, true) !== 0x46546c67    // 'glTF'
      || view.getUint32(16, true) !== 0x4e4f534a) return buf;             // 'JSON'
  const jsonLength = view.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 20, jsonLength))) as GltfJson;
  const images = json.images ?? [];
  if (!images.length || images.some((im) => im.bufferView !== undefined)) return buf;
  for (const m of json.materials ?? []) {
    const pbr = m.pbrMetallicRoughness ??= {};
    if (pbr.metallicRoughnessTexture) {
      // glTF's factors are 1 under a map: without the mean, mirror-black
      // metal - so as in slimTextures, matte stone when there is none
      const [rough, metal] = m.extras?.mrMean ?? [0.9, 0];
      pbr.roughnessFactor = (pbr.roughnessFactor ?? 1) * rough;
      pbr.metallicFactor = (pbr.metallicFactor ?? 1) * metal;
      delete pbr.metallicRoughnessTexture;
    }
    delete m.normalTexture;
    delete m.occlusionTexture;
  }
  for (const im of images) if (im.extras?.small) im.uri = im.extras.small;
  // the JSON chunk again, space-padded to 4 bytes; the BIN chunk as it was
  const text = new TextEncoder().encode(JSON.stringify(json));
  const padded = (text.length + 3) & ~3;
  const rest = new Uint8Array(buf, 20 + jsonLength);
  const out = new Uint8Array(20 + padded + rest.length);
  const ov = new DataView(out.buffer);
  ov.setUint32(0, 0x46546c67, true);
  ov.setUint32(4, view.getUint32(4, true), true);
  ov.setUint32(8, out.length, true);
  ov.setUint32(12, padded, true);
  ov.setUint32(16, 0x4e4f534a, true);
  out.set(text, 20);
  out.fill(0x20, 20 + text.length, 20 + padded);
  out.set(rest, 20 + padded);
  return out.buffer;
}

const TERRAIN_CHUNK = 100;          // metres per terrain mesh
/** Metres between vertices close by: from the sleigh, 2 m looks like 1 m
 *  at a quarter of the vertices. */
const FINE_STEP = 2;
const COARSE_STEP = 4;              // metres between vertices of a distant tile
/** Meshes exist only near where they can be seen: the fog hides everything
 *  past World.viewLimit, so they are built within this many metres beyond
 *  it and dropped again past DROP_MARGIN. Data stays: collision and the
 *  rebuild need it, and it is a fraction of the meshes. */
export const BUILD_MARGIN = 150;
const DROP_MARGIN = 300;
/** Fine terrain chunks built per frame on the way, beyond any already in
 *  view - those are built at once. */
const CHUNKS_PER_FRAME = 3;
/** The 0.5 m cover mask is loaded at a fraction of its size: decoded, a
 *  2,400 px mask is 30 MB. Distant tiles draw a 4 m mesh, so a 4 m mask is
 *  plenty; close by it is loaded at 2 m - at night 1 m shows no more, at
 *  four times the memory. See docs/performance.md. */
const COARSE_COVER = 0.125;
const FULL_COVER = 0.25;
/** Facade colour maps, pixels on the longer side (memory.ts): at night
 *  1,024 px shows no more than this. */
const FACADE_MAX = 512;

/** A tile's own manifest: tile.json. */
export interface TileManifest {
  world: [number, number, number, number, number, number];
  terrain: { file: string; minX: number; minZ: number; cell: number; nx: number; nz: number };
  cover: { file: string; minX: number; minZ: number; res: number; w: number; h: number };
  /** Absent where there is nothing built: forest, lakes, fields. */
  buildings?: { file: string; chunk: number; count: number; triangles: number;
                 /** Merged per chunk and material already (pipeline/pack_buildings.py). */
                 packed?: boolean };
  trees: { file: string; count: number };
  /** Bridge decks; absent where there are none. */
  bridges?: { file: string; count: number };
  /** Flat water surfaces (pipeline/water.py); absent where there is none. */
  water?: { file: string };
  shorelines?: { file: string };
}

/** Ground textures shared by every tile; each adds its own cover mask. */
export type SharedGround = Pick<GroundTextures, 'color' | 'normal'>;

type Uniforms = { uniforms: Record<string, THREE.IUniform> };

/**
 * One piece of the world, loaded at one of two levels:
 *
 *  - coarse: terrain every 4 m, and the data under it - heights, decks,
 *    shores, water - for standing on and as the start of full detail. Out in
 *    the fog it is data only; its meshes are built when it comes near.
 *  - full: 2 m terrain, buildings and trees. The build also has street
 *    furniture, a navigation grid and a minimap per tile; from the sleigh at
 *    night none of them shows, so they are not loaded.
 *
 * Geometry is stored relative to the tile's north-west corner and placed
 * with the mesh position: Berlin is 40 km across, and world coordinates that
 * large lose millimetres in 32-bit vertex positions, which shows as jitter.
 */
export class Tile {
  readonly key: string;
  readonly base: string;
  /** Build version, appended to every URL of the tile; see Manifest.tiles. */
  readonly version: string | undefined;
  readonly bounds: [number, number, number, number];   // x0, z0, x1, z1
  readonly box: number[];
  readonly group = new THREE.Group();
  manifest: TileManifest | null;
  level: 'none' | 'coarse' | 'full' = 'none';
  terrain: TerrainField | null = null;
  /** Bridge decks, from the coarse level on: seen from afar, stood on close up. */
  decks: Decks | null = null;
  shorelines: Shorelines | null = null;
  /** The water's cells and levels, from the coarse level on: what a boat floats on. */
  water: WaterField | null = null;
  trees: Tree[] = [];
  buildings = 0;

  readonly animated: Uniforms[] = [];
  readonly windowMats: THREE.MeshStandardMaterial[] = [];

  private ground: GroundTextures | null = null;
  /** What the coarse level runs on; the ground switches to a full-size
   *  cover mask for full detail and back. */
  private small: GroundTextures | null = null;
  private fullTextures: THREE.Texture[] = [];
  private deckMesh: THREE.Mesh | null = null;
  private shoreMesh: THREE.Group | null = null;
  private waterMat: THREE.MeshStandardMaterial | null = null;
  /** Shared facade textures held by this tile's buildings. */
  private sharedKeys: string[] = [];
  private coarse: THREE.Mesh | null = null;
  private fine = new THREE.Group();
  /** Fine terrain chunks built now, by chunkKey(); one material and one
   *  index for all of them. */
  private chunks = new Map<number, THREE.Mesh>();
  private fineMat: THREE.MeshStandardMaterial | null = null;
  private fineIndex: THREE.BufferAttribute | null = null;
  private open = new THREE.Group();
  private textures = new Set<THREE.Texture>();
  private disposed = false;

  constructor(key: string, base: string, world: number[], manifest: TileManifest | null = null,
              version?: string) {
    this.key = key;
    this.base = base;
    this.version = version;
    this.box = world;
    this.bounds = [world[0], world[2], world[3], world[5]];
    this.manifest = manifest;
    this.group.name = `tile ${key}`;
    this.group.position.set(this.bounds[0], 0, this.bounds[1]);
    this.group.add(this.fine, this.open);
  }

  /** Shortest distance from (x, z) to the tile, 0 inside it. */
  distance(x: number, z: number): number {
    const [x0, z0, x1, z1] = this.bounds;
    return Math.hypot(Math.max(x0 - x, 0, x - x1), Math.max(z0 - z, 0, z - z1));
  }

  contains(x: number, z: number): boolean {
    const [x0, z0, x1, z1] = this.bounds;
    return x >= x0 && z >= z0 && x < x1 && z < z1;
  }

  /* --- loading ----------------------------------------------------------- */

  private url(file: string): string {
    return this.base + file + `?c=${CACHE}` + (this.version ? `&v=${this.version}` : '');
  }

  /** Downloads started and not yet used, by file: see prefetch(). */
  private downloads = new Map<string, Promise<ArrayBuffer>>();

  /** A file's bytes, from a download prefetch() started if there is one. */
  private bytes(file: string): Promise<ArrayBuffer> {
    const started = this.downloads.get(file);
    if (started) {
      this.downloads.delete(file);
      return started;
    }
    return fetch(this.url(file)).then((res) => {
      if (!res.ok) throw new Error(`${this.url(file)} (${res.status})`);
      return res.arrayBuffer();
    });
  }

  private async json<T>(file: string): Promise<T> {
    return JSON.parse(new TextDecoder().decode(await this.bytes(file))) as T;
  }

  /** The files a level needs, besides those the level below has. */
  private files(level: 'coarse' | 'full'): string[] {
    const m = this.manifest!;
    if (level === 'coarse') {
      return [m.terrain.file, m.cover.file, m.bridges?.file, m.water?.file, m.shorelines?.file]
        .filter((f): f is string => !!f);
    }
    return [m.trees.file, m.cover.file, m.buildings?.file].filter((f): f is string => !!f);
  }

  /**
   * Start downloading what raising this tile to `level` will take, while
   * another tile is still being built: the network and the main thread then
   * work at once. load*() picks the downloads up.
   */
  async prefetch(level: 'coarse' | 'full'): Promise<void> {
    if (!this.manifest) {
      const res = await fetch(this.url('tile.json'));
      if (!res.ok) return;
      this.manifest = await res.json() as TileManifest;
    }
    const levels = level === 'full' && this.level === 'none' ? ['coarse', 'full'] as const : [level];
    for (const l of levels) {
      for (const file of this.files(l)) {
        if (this.downloads.has(file)) continue;
        const p = fetch(this.url(file)).then((res) => {
          if (!res.ok) throw new Error(`${this.url(file)} (${res.status})`);
          return res.arrayBuffer();
        });
        // a failed prefetch is fetched again when it is needed
        p.catch(() => { if (this.downloads.get(file) === p) this.downloads.delete(file); });
        this.downloads.set(file, p);
      }
    }
  }

  /**
   * The cover mask as a texture: decoded byte for byte and scaled in the
   * worker (mapworker.ts), never through the browser's image handling, which
   * does its own thing with the alpha channel - the water class.
   */
  private async coverTexture(png: ArrayBuffer, scale: number, aniso: number): Promise<THREE.Texture> {
    const r = await tileJob<Raster>({ kind: 'cover', png, scale }, [png]);
    const tex = new THREE.DataTexture(r.data, r.w, r.h, THREE.RGBAFormat, THREE.UnsignedByteType);
    // row 0 is the north edge, i.e. the minimum z
    tex.flipY = false;
    tex.colorSpace = THREE.NoColorSpace;
    tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.magFilter = THREE.LinearFilter;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.generateMipmaps = true;
    tex.anisotropy = aniso;
    tex.needsUpdate = true;
    // the bytes are on the GPU now; keep the size for measuring
    tex.onUpdate = () => {
      tex.userData.size = [r.w, r.h];
      (tex.image as { data: Uint8Array | null }).data = null;
    };
    this.textures.add(tex);
    return tex;
  }

  /** What every level needs: manifest, terrain, cover mask. */
  async loadCoarse(shared: SharedGround, aniso: number): Promise<void> {
    if (!this.manifest) {
      const res = await fetch(this.url('tile.json'));
      if (!res.ok) throw new Error(`${this.url('tile.json')} (${res.status})`);
      this.manifest = await res.json() as TileManifest;
    }
    const m = this.manifest;
    const [tbuf, cover, bridges, water, shore] = await Promise.all([
      this.bytes(m.terrain.file),
      this.bytes(m.cover.file).then((png) => this.coverTexture(png, COARSE_COVER, aniso)),
      m.bridges ? this.json<ConstructorParameters<typeof Decks>[0]>(m.bridges.file) : Promise.resolve(null),
      m.water ? this.json<Parameters<typeof waterMesh>[0]>(m.water.file) : Promise.resolve(null),
      m.shorelines ? this.json<ShoreData>(m.shorelines.file) : Promise.resolve(null),
    ]);
    if (this.disposed) return;
    this.terrain = new TerrainField(tbuf);
    if (bridges) this.decks = new Decks(bridges);
    if (shore) this.shorelines = new Shorelines(shore);
    this.ground = {
      ...shared, cover,
      coverMin: new THREE.Vector2(m.cover.minX, m.cover.minZ),
      coverSize: new THREE.Vector2(m.cover.w * m.cover.res, m.cover.h * m.cover.res),
    };
    this.small = this.ground;
    await upload(cover);
    if (this.disposed) return;
    // terrain, deck and shore meshes follow in stream(), if this tile is
    // near enough to be seen
    if (water) {
      this.water = new WaterField(water);
      const mat = waterMaterial();
      this.animated.push(mat.userData as Uniforms);
      const mesh = waterMesh(water, this.bounds[0], this.bounds[1], mat);
      freeOnUpload(mesh.geometry);
      this.group.add(mesh);
      this.waterMat = mat;
    }
    this.level = 'coarse';
  }

  /** The deck slabs, in whichever ground textures the tile has now. */
  private setDecks(): void {
    if (!this.decks) return;
    if (this.deckMesh) {
      (this.deckMesh.material as THREE.Material).dispose();
      this.deckMesh.material = bridgeMaterial(this.ground ?? undefined, true);
      return;
    }
    this.deckMesh = this.decks.mesh(this.bounds[0], this.bounds[1], this.ground ?? undefined);
    freeOnUpload(this.deckMesh.geometry);
    this.group.add(this.deckMesh);
  }

  private setShores(): void {
    if (!this.shorelines || !this.ground) return;
    if (this.shoreMesh) {
      this.shoreMesh.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (!mesh.isMesh || mesh.name !== 'bank tops') return;
        for (const mat of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) mat.dispose();
        mesh.material = terrainMaterial(this.ground!);
      });
      return;
    }
    this.shoreMesh = this.shorelines.meshes(this.bounds[0], this.bounds[1], terrainMaterial(this.ground));
    this.group.add(this.shoreMesh);
  }

  groundHeight(x: number, z: number): number {
    return this.shorelines?.height(x, z) ?? this.terrain?.height(x, z) ?? 0;
  }

  /**
   * Everything else, on top of loadCoarse(). Built a few milliseconds at a
   * time across frames (see frames.ts), out of sight until complete; given
   * up, and tidied away, if the tile is dropped meanwhile.
   */
  async loadFull(aniso: number, x: number, z: number, reach: number): Promise<void> {
    const m = this.manifest!;
    const live = () => !this.disposed && this.level === 'coarse';
    this.fine.visible = this.open.visible = false;
    const [tbuf, gltf, png] = await Promise.all([
      this.bytes(m.trees.file),
      m.buildings ? this.bytes(m.buildings.file).then((b) => gltfLoader.parseAsync(slimGlb(b), this.base))
                  : Promise.resolve(null),
      this.bytes(m.cover.file),
    ]);
    if (!live()) return this.unloadFull();
    // full-size ground textures in place of the coarse level's small ones
    const cover = await this.coverTexture(png, FULL_COVER, aniso);
    this.fullTextures.push(cover);
    for (const tex of this.fullTextures) await upload(tex);
    if (!live()) return this.unloadFull();
    this.ground = { ...this.small!, cover };

    this.trees = parseTrees(tbuf);
    await this.buildFine(x, z, reach, live);
    if (!live()) return this.unloadFull();
    if (gltf) {
      if (m.buildings?.packed) await this.addPackedBuildings(gltf, aniso);
      else await this.buildBuildings(gltf, aniso);
    }
    if (!live()) return this.unloadFull();
    this.buildTrees();
    await breathe();
    if (!live()) return this.unloadFull();
    if (this.deckMesh) this.setDecks();
    if (this.shoreMesh) this.setShores();
    this.buildings = m.buildings?.count ?? 0;
    this.dropCoarse();
    this.fine.visible = this.open.visible = true;
    this.level = 'full';
  }

  /** Back to coarse: drop everything loadFull() added. */
  dropFull(): void {
    if (this.level !== 'full') return;
    this.unloadFull();
    if (!this.disposed) {
      if (this.deckMesh) this.setDecks();
      if (this.shoreMesh) this.setShores();
    }
  }

  /** Whatever full detail has built so far, gone again; the coarse level's
   *  small textures back in place. */
  private unloadFull(): void {
    for (const g of [this.fine, this.open]) {
      disposeTree(g, this.textures);
      g.clear();
    }
    this.chunks.clear();
    this.fineMat = null;
    this.fineIndex = null;
    this.windowMats.length = 0;
    for (const key of this.sharedKeys) sharedTextures.release(key);
    this.sharedKeys = [];
    for (const tex of this.fullTextures) {
      tex.dispose();
      this.textures.delete(tex);
    }
    this.fullTextures = [];
    if (this.small) this.ground = this.small;
    // only the coarse level's animated materials are left
    const coarse = this.coarse?.material as THREE.MeshStandardMaterial | undefined;
    this.animated.splice(0, this.animated.length,
      ...[coarse, this.waterMat].filter((x) => x).map((x) => x!.userData as Uniforms));
    this.trees = [];
    this.buildings = 0;
    if (this.coarse) this.coarse.visible = true;
    if (this.level === 'full') this.level = 'coarse';
  }

  dispose(): void {
    this.disposed = true;
    this.unloadFull();
    disposeTree(this.group, this.textures);
    for (const t of this.textures) t.dispose();
    this.textures.clear();
    this.group.removeFromParent();
    this.level = 'none';
  }

  /* --- terrain ----------------------------------------------------------- */

  /** One mesh over the whole tile, every COARSE_STEP metres. */
  private buildCoarse(): void {
    const t = this.terrain!;
    const nx = Math.floor((t.nx - 1) / COARSE_STEP) + 1;
    const nz = Math.floor((t.nz - 1) / COARSE_STEP) + 1;
    const geo = this.terrainGeometry(0, 0, nx, nz, COARSE_STEP, gridIndex(nx, nz));
    freeOnUpload(geo);
    const mesh = new THREE.Mesh(geo, this.terrainMat());
    mesh.name = 'terrain';
    this.coarse = mesh;
    this.group.add(mesh);
  }

  /**
   * Called every frame with where the player is and where the fog closes:
   * meshes only where they can be seen. A full tile holds fine terrain just
   * within reach - a 1 km tile is far more than the circle of view - and no
   * coarse mesh under it; a tile out in the fog holds no meshes at all.
   */
  stream(x: number, z: number, view: number): void {
    if (this.level === 'none' || !this.terrain) return;
    const d = this.distance(x, z), build = view + BUILD_MARGIN, drop = view + DROP_MARGIN;
    if (d <= build) {
      if (!this.deckMesh) this.setDecks();
      if (!this.shoreMesh) this.setShores();
    } else if (d > drop) {
      this.dropDecks();
      this.dropShores();
    }
    if (this.level === 'full') {
      this.streamFine(x, z, view, build, drop);
    } else if (d <= build) {
      if (!this.coarse && this.ground) this.buildCoarse();
    } else if (d > drop) {
      this.dropCoarse();
    }
  }

  private static chunkKey(cx: number, cz: number): number { return cz * 65536 + cx; }

  /** Distance from (x, z) to the fine chunk from cell (cx, cz). */
  private chunkDistance(cx: number, cz: number, x: number, z: number): number {
    const t = this.terrain!;
    const x0 = t.minX + cx * t.cell, x1 = t.minX + Math.min(cx + TERRAIN_CHUNK + 1, t.nx) * t.cell;
    const z0 = t.minZ + cz * t.cell, z1 = t.minZ + Math.min(cz + TERRAIN_CHUNK + 1, t.nz) * t.cell;
    return Math.hypot(Math.max(x0 - x, 0, x - x1), Math.max(z0 - z, 0, z - z1));
  }

  private buildChunk(cx: number, cz: number): void {
    const n = TERRAIN_CHUNK / FINE_STEP + 1;
    this.fineIndex ??= gridIndex(n, n);
    this.fineMat ??= this.terrainMat();
    const geo = this.terrainGeometry(cx, cz, n, n, FINE_STEP, this.fineIndex);
    // the shared index stays: every chunk's upload needs it
    freeOnUpload(geo, geo.index === this.fineIndex);
    const mesh = new THREE.Mesh(geo, this.fineMat);
    mesh.name = 'terrain';
    this.fine.add(mesh);
    this.chunks.set(Tile.chunkKey(cx, cz), mesh);
  }

  /** The fine chunks within `reach` of (x, z), nearest first, a few
   *  milliseconds at a time. */
  private async buildFine(x: number, z: number, reach: number, live: () => boolean): Promise<void> {
    const t = this.terrain!;
    const todo: [number, number, number][] = [];
    for (let cz = 0; cz < t.nz - 1; cz += TERRAIN_CHUNK) {
      for (let cx = 0; cx < t.nx - 1; cx += TERRAIN_CHUNK) {
        const d = this.chunkDistance(cx, cz, x, z);
        if (d <= reach && !this.chunks.has(Tile.chunkKey(cx, cz))) todo.push([d, cx, cz]);
      }
    }
    todo.sort((a, b) => a[0] - b[0]);
    for (const [, cx, cz] of todo) {
      this.buildChunk(cx, cz);
      await breathe();
      if (!live()) return;
    }
  }

  /** Keep the fine chunks in step with the player: drop those far behind,
   *  build those coming up - at once if already in view. */
  private streamFine(x: number, z: number, view: number, build: number, drop: number): void {
    const t = this.terrain!;
    let built = 0;
    for (let cz = 0; cz < t.nz - 1; cz += TERRAIN_CHUNK) {
      for (let cx = 0; cx < t.nx - 1; cx += TERRAIN_CHUNK) {
        const key = Tile.chunkKey(cx, cz), mesh = this.chunks.get(key);
        const d = this.chunkDistance(cx, cz, x, z);
        if (mesh && d > drop) {
          mesh.geometry.dispose();
          this.fine.remove(mesh);
          this.chunks.delete(key);
        } else if (!mesh && (d <= view || (d <= build && built < CHUNKS_PER_FRAME))) {
          this.buildChunk(cx, cz);
          built++;
        }
      }
    }
  }

  private dropCoarse(): void {
    if (!this.coarse) return;
    const mat = this.coarse.material as THREE.MeshStandardMaterial;
    this.coarse.geometry.dispose();
    mat.dispose();
    this.coarse.removeFromParent();
    this.forget(mat);
    this.coarse = null;
  }

  private dropDecks(): void {
    if (!this.deckMesh) return;
    this.deckMesh.geometry.dispose();
    (this.deckMesh.material as THREE.Material).dispose();
    this.deckMesh.removeFromParent();
    this.deckMesh = null;
  }

  private dropShores(): void {
    if (!this.shoreMesh) return;
    disposeTree(this.shoreMesh, this.textures);
    this.shoreMesh.removeFromParent();
    this.shoreMesh = null;
  }

  /** A material's per-frame uniforms, no longer to be updated. */
  private forget(mat: THREE.Material): void {
    const i = this.animated.indexOf(mat.userData as Uniforms);
    if (i >= 0) this.animated.splice(i, 1);
  }

  private terrainMat(): THREE.MeshStandardMaterial {
    const mat = terrainMaterial(this.ground!);
    this.animated.push(mat.userData as Uniforms);
    return mat;
  }

  /** nx x nz vertices from cell (c0, r0), `step` cells apart, tile-relative. */
  private terrainGeometry(c0: number, r0: number, nx: number, nz: number,
                          step: number, index: THREE.BufferAttribute): THREE.BufferGeometry {
    const t = this.terrain!;
    const ox = this.bounds[0], oz = this.bounds[1];
    const pos = new Float32Array(nx * nz * 3);
    const nor = new Float32Array(nx * nz * 3);
    let p = 0;
    for (let j = 0; j < nz; j++) {
      for (let i = 0; i < nx; i++) {
        const gi = Math.min(c0 + i * step, t.nx - 1);
        const gj = Math.min(r0 + j * step, t.nz - 1);
        // vertices sit on cell centres, where the samples are
        pos[p] = t.minX + (gi + 0.5) * t.cell - ox;
        pos[p + 1] = t.at(gi, gj);
        pos[p + 2] = t.minZ + (gj + 0.5) * t.cell - oz;
        const dx = t.at(gi + 1, gj) - t.at(gi - 1, gj);
        const dz = t.at(gi, gj + 1) - t.at(gi, gj - 1);
        const l = Math.hypot(dx, 2 * t.cell, dz);
        nor[p] = -dx / l;
        nor[p + 1] = (2 * t.cell) / l;
        nor[p + 2] = -dz / l;
        p += 3;
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    if (this.shorelines) {
      const kept: number[] = [];
      for (let j = 0; j + 1 < nz; j++) {
        for (let i = 0; i + 1 < nx; i++) {
          if (this.shorelines.replaces(c0 + i * step, r0 + j * step)) continue;
          const first = (j * (nx - 1) + i) * 6;
          for (let k = 0; k < 6; k++) kept.push(index.getX(first + k));
        }
      }
      geo.setIndex(kept);
    } else geo.setIndex(index);
    geo.computeBoundingSphere();
    return geo;
  }

  /* --- things standing on it --------------------------------------------- */

  /**
   * Buildings arrive as one glTF node per building with a mesh per material,
   * thousands of meshes per tile, and are merged here into one mesh per
   * (chunk, material). Chunks keep frustum culling useful; merging keeps the
   * draw count in the low hundreds.
   */
  private async buildBuildings(gltf: { scene: THREE.Group }, aniso: number): Promise<void> {
    gltf.scene.updateMatrixWorld(true);
    const groups = new Map<string, { mat: THREE.Material; geos: THREE.BufferGeometry[] }>();
    const toTile = new THREE.Matrix4().makeTranslation(-this.bounds[0], 0, -this.bounds[1]);
    const meshes: THREE.Mesh[] = [];
    gltf.scene.traverse((o) => { if ((o as THREE.Mesh).isMesh) meshes.push(o as THREE.Mesh); });
    for (const mesh of meshes) {
      let chunk: string | undefined;
      for (let p: THREE.Object3D | null = mesh; p && chunk === undefined; p = p.parent) {
        chunk = p.userData.chunk as string | undefined;
      }
      const mat = mesh.material as THREE.Material;
      const key = `${chunk ?? '-'}|${mat.uuid}`;
      let g = groups.get(key);
      if (!g) { g = { mat, geos: [] }; groups.set(key, g); }
      g.geos.push(cleanGeometry(mesh.geometry.clone()
        .applyMatrix4(mesh.matrixWorld).applyMatrix4(toTile)));
      mesh.geometry.dispose();
      await breathe();
      if (this.disposed) return;
    }
    // the same facade textures come with every tile: keep one copy of each
    const facades = new Set([...groups.values()].map((g) => g.mat));
    await slimTextures(facades, FACADE_MAX);
    this.sharedKeys.push(...shareMaterialTextures(facades));

    for (const { mat, geos } of groups.values()) {
      const merged = mergeGeometries(geos, false);
      for (const g of geos) g.dispose();
      await breathe();
      if (!merged) continue;
      merged.computeBoundingSphere();
      freeOnUpload(merged);
      const std = mat as THREE.MeshStandardMaterial;
      for (const tex of [std.map, std.normalMap, std.roughnessMap, std.aoMap]) {
        if (tex) tex.anisotropy = aniso;
      }
      // OSM2World's window layer: lit from inside after dark
      if (std.name?.startsWith('Windows') && std.map) {
        std.emissiveMap = std.map;
        std.emissive = new THREE.Color(0, 0, 0);
        litWindows(std);
        this.windowMats.push(std);
      }
      const mesh = new THREE.Mesh(merged, mat);
      mesh.name = 'buildings';
      this.open.add(mesh);
    }
  }

  /**
   * Buildings from a packed file: already one mesh per (chunk, material),
   * tile-relative. Taken over as they are - nothing to clone or merge.
   */
  private async addPackedBuildings(gltf: { scene: THREE.Group }, aniso: number): Promise<void> {
    const meshes: THREE.Mesh[] = [];
    gltf.scene.traverse((o) => { if ((o as THREE.Mesh).isMesh) meshes.push(o as THREE.Mesh); });
    const mats = new Set(meshes.map((m) => m.material as THREE.Material));
    // dropped meanwhile or not, carry on: loadFull() tidies up after
    await slimTextures(mats, FACADE_MAX);
    this.sharedKeys.push(...shareMaterialTextures(mats));
    const done = new Set<THREE.Material>();
    for (const mesh of meshes) {
      const mat = mesh.material as THREE.MeshStandardMaterial;
      if (!done.has(mat)) {
        done.add(mat);
        for (const tex of [mat.map, mat.normalMap, mat.roughnessMap, mat.aoMap]) {
          if (tex) tex.anisotropy = aniso;
        }
        // OSM2World's window layer: lit from inside after dark
        if (mat.name?.startsWith('Windows') && mat.map) {
          mat.emissiveMap = mat.map;
          mat.emissive = new THREE.Color(0, 0, 0);
          litWindows(mat);
          this.windowMats.push(mat);
        }
      }
      mesh.geometry.computeBoundingSphere();
      freeOnUpload(mesh.geometry);
      mesh.removeFromParent();
      mesh.position.set(0, 0, 0);
      mesh.updateMatrix();
      mesh.name = 'buildings';
      this.open.add(mesh);
      await breathe();
      if (this.disposed) return;
    }
  }

  /**
   * Trees as instanced meshes: one trunk and one crown per cadastre record,
   * scaled from its surveyed height, crown diameter and trunk girth.
   */
  private buildTrees(): void {
    if (!this.trees.length) return;
    const broad = this.trees.filter((t) => t.form !== 1);
    const conifer = this.trees.filter((t) => t.form === 1);
    const ox = this.bounds[0], oz = this.bounds[1];

    const trunks = new THREE.InstancedMesh(TRUNK_GEO(), trunkMaterial(), this.trees.length);
    const crowns = new THREE.InstancedMesh(CROWN_GEO(), crownMaterial(), broad.length);
    const cones = new THREE.InstancedMesh(CONE_GEO(), crownMaterial(), conifer.length);

    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const up = new THREE.Vector3(0, 1, 0);
    const col = new THREE.Color();
    let ti = 0, bi = 0, ci = 0;
    for (const t of this.trees) {
      const rnd = fract(Math.sin(t.x * 12.9898 + t.z * 78.233) * 43758.5453);
      // where the crown starts: street trees are limbed up to clear traffic
      const base = t.height * (t.form === 1 ? 0.12 : t.form === 2 ? 0.2 : 0.36);
      const crownH = t.height - base;
      const d = Math.max(0.12, t.trunk);
      const x = t.x - ox, z = t.z - oz;
      q.setFromAxisAngle(up, rnd * Math.PI * 2);
      m.compose(new THREE.Vector3(x, t.y - 0.2, z), q,
                new THREE.Vector3(d, base + crownH * 0.45, d));
      trunks.setMatrixAt(ti++, m);

      leafColour(col, t, rnd);
      const r = t.crown / 2;
      if (t.form === 1) {
        m.compose(new THREE.Vector3(x, t.y + base, z), q, new THREE.Vector3(r, crownH, r));
        cones.setMatrixAt(ci, m);
        cones.setColorAt(ci++, col);
      } else {
        m.compose(new THREE.Vector3(x, t.y + base + crownH / 2, z), q,
                  new THREE.Vector3(r, crownH / 2, r * (0.85 + 0.3 * rnd)));
        crowns.setMatrixAt(bi, m);
        crowns.setColorAt(bi++, col);
      }
    }
    for (const im of [trunks, crowns, cones]) {
      im.instanceMatrix.needsUpdate = true;
      if (im.instanceColor) im.instanceColor.needsUpdate = true;
      im.computeBoundingSphere();
      im.name = 'trees';
      this.open.add(im);
    }
  }

}

/* --- helpers --------------------------------------------------------------- */

let worker: Worker | null = null;
let queue: Promise<unknown> = Promise.resolve();

/** One job at a time on the shared tile worker (mapworker.ts). */
function tileJob<T>(job: CoverJob, transfer: Transferable[]): Promise<T> {
  worker ??= new Worker(new URL('./mapworker.ts', import.meta.url), { type: 'module' });
  const w = worker;
  const next = queue.then(() => new Promise<T>((resolve, reject) => {
    w.onmessage = (e: MessageEvent<{ ok?: T; error?: string }>) =>
      (e.data.error !== undefined ? reject(new Error(e.data.error)) : resolve(e.data.ok as T));
    w.onerror = (e) => reject(new Error(e.message));
    w.postMessage(job, transfer);
  }));
  queue = next.catch(() => undefined);
  return next;
}

/** Triangle indices of an nx x nz vertex grid, two triangles a cell. */
function gridIndex(nx: number, nz: number): THREE.BufferAttribute {
  const n = (nx - 1) * (nz - 1) * 6;
  const index = nx * nz > 65535 ? new Uint32Array(n) : new Uint16Array(n);
  let k = 0;
  for (let j = 0; j < nz - 1; j++) {
    for (let i = 0; i < nx - 1; i++) {
      const a = j * nx + i, b = a + 1, c = a + nx, d = c + 1;
      index[k++] = a; index[k++] = c; index[k++] = b;
      index[k++] = b; index[k++] = c; index[k++] = d;
    }
  }
  return new THREE.BufferAttribute(index, 1);
}

/** mergeGeometries needs identical attribute sets and indices throughout. */
function cleanGeometry(geo: THREE.BufferGeometry): THREE.BufferGeometry {
  for (const name of Object.keys(geo.attributes)) {
    if (name !== 'position' && name !== 'normal' && name !== 'uv') geo.deleteAttribute(name);
  }
  if (!geo.attributes.uv) {
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(
      new Float32Array(geo.attributes.position.count * 2), 2));
  }
  if (!geo.attributes.normal) geo.computeVertexNormals();
  if (!geo.index) geo.setIndex([...Array(geo.attributes.position.count).keys()]);
  return geo;
}

/** Free the GPU side of everything under `root`, sparing shared tree shapes. */
function disposeTree(root: THREE.Object3D, owned: Set<THREE.Texture>): void {
  const shared = new Set([TRUNK_GEO(), CROWN_GEO(), CONE_GEO()]);
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    if (!shared.has(mesh.geometry)) mesh.geometry.dispose();
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const mat of mats) {
      const std = mat as THREE.MeshStandardMaterial;
      for (const tex of [std.map, std.normalMap, std.roughnessMap, std.aoMap,
                         std.emissiveMap, std.metalnessMap]) {
        if (tex && !owned.has(tex) && !sharedTextures.has(tex)) tex.dispose();
      }
      mat.dispose();
    }
    if ((mesh as unknown as THREE.InstancedMesh).isInstancedMesh) {
      (mesh as unknown as THREE.InstancedMesh).dispose();
    }
  });
}

function once<T>(make: () => T): () => T {
  let v: T | undefined;
  return () => (v ??= make());
}

/* --- tree geometry ------------------------------------------------------- */

function fract(v: number): number { return v - Math.floor(v); }

// sRGB leaf greens by genus index (see GENERA in pipeline/trees.py)
const LEAF: Record<number, [number, number, number]> = {
  0: [0.33, 0.45, 0.20], 1: [0.36, 0.48, 0.20], 2: [0.31, 0.45, 0.18],
  3: [0.27, 0.39, 0.16], 4: [0.40, 0.49, 0.23], 5: [0.25, 0.41, 0.17],
  6: [0.42, 0.51, 0.21], 7: [0.45, 0.54, 0.25], 8: [0.34, 0.45, 0.19],
  9: [0.32, 0.46, 0.19], 10: [0.38, 0.49, 0.22], 11: [0.37, 0.41, 0.21],
  12: [0.17, 0.30, 0.17], 13: [0.35, 0.44, 0.20], 14: [0.34, 0.43, 0.20],
  15: [0.30, 0.43, 0.18], 16: [0.44, 0.52, 0.28], 17: [0.47, 0.53, 0.22],
  18: [0.33, 0.44, 0.20], 19: [0.36, 0.45, 0.21],
};

function leafColour(out: THREE.Color, t: Tree, rnd: number): void {
  const base = t.form === 1 ? [0.16, 0.28, 0.16] : (LEAF[t.genus] ?? LEAF[0]);
  const j = 0.88 + rnd * 0.24;
  out.setRGB(base[0] * j, base[1] * j, base[2] * (0.9 + rnd * 0.2), THREE.SRGBColorSpace);
}

const TRUNK_GEO = once(() => new THREE.CylinderGeometry(0.36, 0.5, 1, 7, 1).translate(0, 0.5, 0));

/**
 * A unit crown (radius 1, centred) built from a cluster of displaced spheres,
 * so the silhouette is lumpy rather than a ball. Vertex colours carry a baked
 * occlusion term: darker underneath and toward the core.
 */
const CROWN_GEO = once((): THREE.BufferGeometry => {
  const parts: THREE.BufferGeometry[] = [];
  const blobs: [number, number, number, number][] = [
    [0, 0.1, 0, 0.78], [0.42, -0.1, 0.12, 0.55], [-0.38, -0.05, -0.2, 0.58],
    [0.08, -0.12, -0.45, 0.52], [-0.12, 0.0, 0.44, 0.54], [0.05, 0.48, 0.05, 0.5],
  ];
  for (const [bx, by, bz, br] of blobs) {
    const s = new THREE.IcosahedronGeometry(br, 1);
    const p = s.attributes.position as THREE.BufferAttribute;
    for (let i = 0; i < p.count; i++) {
      const v = new THREE.Vector3().fromBufferAttribute(p, i);
      const k = 1 + 0.16 * Math.sin(v.x * 9.1 + v.y * 7.3) * Math.cos(v.z * 8.7 - v.y * 5.1);
      v.multiplyScalar(k).add(new THREE.Vector3(bx, by, bz));
      p.setXYZ(i, v.x, v.y, v.z);
    }
    s.computeVertexNormals();
    parts.push(s.toNonIndexed());
  }
  const geo = mergeGeometries(parts, false)!;
  const p = geo.attributes.position as THREE.BufferAttribute;
  const colours = new Float32Array(p.count * 3);
  for (let i = 0; i < p.count; i++) {
    const y = p.getY(i);
    const r = Math.hypot(p.getX(i), p.getY(i), p.getZ(i));
    const ao = THREE.MathUtils.clamp(0.45 + 0.35 * (y + 1) + 0.25 * r, 0.35, 1.0);
    colours.set([ao, ao, ao], i * 3);
  }
  geo.setAttribute('color', new THREE.BufferAttribute(colours, 3));
  return geo;
});

/** Unit conifer: base radius 1 at y = 0, tip at y = 1, in three tiers. */
const CONE_GEO = once((): THREE.BufferGeometry => {
  const parts: THREE.BufferGeometry[] = [];
  for (let k = 0; k < 3; k++) {
    const h = 0.55 - k * 0.08;
    const r = 1 - k * 0.28;
    parts.push(new THREE.ConeGeometry(r, h, 9, 1)
      .translate(0, k * 0.27 + h / 2, 0).toNonIndexed());
  }
  const geo = mergeGeometries(parts, false)!;
  const p = geo.attributes.position as THREE.BufferAttribute;
  const colours = new Float32Array(p.count * 3);
  for (let i = 0; i < p.count; i++) {
    const ao = 0.5 + 0.5 * Math.min(1, p.getY(i) + 0.3);
    colours.set([ao, ao, ao], i * 3);
  }
  geo.setAttribute('color', new THREE.BufferAttribute(colours, 3));
  return geo;
});

export type { GroundKind };
