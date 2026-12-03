import * as THREE from 'three';
import { Decks } from './bridges';
import { bridgeMaterial } from './materials';
import { freeOnUpload } from './memory';

interface MeshData { v: [number, number, number][]; i: number[] }
export interface ShoreData {
  step: number;
  cols: number;
  cells: number[];
  top: MeshData & { r: number[][] };
  walls: MeshData;
}

/** The mapped river edge and its replacement ground triangles. */
export class Shorelines {
  private readonly cells: Set<number>;
  private readonly step: number;
  private readonly cols: number;
  /** The bank tops, as a deck to stand on; drawn from it too. */
  private readonly field: Decks;
  /** Quay walls, flat: x, y, z per vertex. */
  private readonly walls: { v: Float64Array; i: Uint32Array };

  constructor(data: ShoreData) {
    this.cells = new Set(data.cells);
    this.step = data.step;
    this.cols = data.cols;
    this.field = new Decks({ decks: [{ k: 'road', t: 0, mesh: data.top,
      p: [[0, 0, 0, 1, 1], [1, 0, 0, 1, 1]] }] });
    this.walls = { v: Float64Array.from(data.walls.v.flatMap(([x, z, y]) => [x, y, z])), i: Uint32Array.from(data.walls.i) };
  }

  /** Cells use the same 4 m alignment as the coarse terrain mesh. */
  replaces(col: number, row: number): boolean {
    return this.cells.has(Math.floor(row / this.step) * this.cols + Math.floor(col / this.step));
  }

  height(x: number, z: number): number | null {
    return this.field.at(x, z)[0]?.y ?? null;
  }

  meshes(ox: number, oz: number, ground: THREE.Material): THREE.Group {
    const group = new THREE.Group();
    group.name = 'shorelines';
    const geometry = ({ v, i }: { v: Float64Array; i: Uint32Array }) => {
      const pos = new Float32Array(v.length);
      for (let k = 0; k < v.length; k += 3) { pos[k] = v[k] - ox; pos[k + 1] = v[k + 1]; pos[k + 2] = v[k + 2] - oz; }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      g.setIndex(new THREE.BufferAttribute(v.length / 3 > 65535 ? i.slice() : Uint16Array.from(i), 1));
      g.computeVertexNormals();
      g.computeBoundingSphere();
      return g;
    };
    const land = new THREE.Mesh(geometry(this.field.surface(0)), ground);
    land.name = 'bank tops';
    freeOnUpload(land.geometry);
    group.add(land);
    if (this.walls.i.length) {
      const g = geometry(this.walls);
      const n = this.walls.v.length / 3;
      const color = new THREE.Color(0x827b68);
      const colors = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) {
        const damp = i % 4 === 1 || i % 4 === 2 ? 0.68 : 1;
        colors.set([color.r * damp, color.g * damp, color.b * damp], i * 3);
      }
      g.setAttribute('color', new THREE.BufferAttribute(colors, 3));
      g.setAttribute('surfaceType', new THREE.Float32BufferAttribute(new Float32Array(n).fill(5), 1));
      const walls = new THREE.Mesh(g, bridgeMaterial());
      walls.name = 'quays';
      freeOnUpload(g);
      group.add(walls);
    }
    return group;
  }
}
