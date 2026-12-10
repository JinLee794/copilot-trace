// The paper diorama as three.js objects. Everything here is flat cutouts standing in a shallow 3D space: terraced lanes
// of folded cardstock, upright cards, a ribbon of beads, and a billboarded head. Nothing is mounted per raw log record:
// a fixed pool of card meshes is re-assigned as the camera moves, and card pictures are painted on demand.
import {
  AddEquation,
  BufferAttribute,
  BufferGeometry,
  CircleGeometry,
  Color,
  CustomBlending,
  DoubleSide,
  DynamicDrawUsage,
  FrontSide,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  OneFactor,
  OneMinusSrcAlphaFactor,
  PlaneGeometry,
  Quaternion,
  Raycaster,
  ShaderMaterial,
  Vector2,
  Vector3,
  type Camera,
  type MeshBasicMaterialParameters,
  type Texture
} from 'three'
import type { SceneLayout } from '@core/layout'
import type { TraceStep } from '@core/types'
import { AVATAR_HOVER, AVATAR_SIZE, CARD_DZ, CARD_H, CARD_W, YAW, pathPoint, windowRange, type Point3 } from './camera'
import { CardTextures, paintAvatarSheet, paintGrain, paintPlaceholder, paintRing, paintShadow, rng, toTexture, type Mood } from './paint'
import { LANE_COLORS, PAPER } from './theme'

/** Card meshes in the pool: the most cards that are ever on screen at once. */
export const CARD_SLOTS = 96
const TRAIL_DOTS = 9
const MOOD_OFFSET: Record<Mood, [number, number]> = { idle: [0, 0.5], wait: [0.5, 0.5], error: [0, 0], done: [0.5, 0] }

export interface WorldFrame {
  /** Fractional playhead position. */
  u: number
  /** Camera target x and the visible half-span along the time axis, in world units. */
  camX: number
  half: number
  camera: Camera
  now: number
  reduced: boolean
  playing: boolean
  /** Positions (not step indices) of the selected and hovered cards, or -1. */
  selectedPos: number
  hoverPos: number
  /** Position the head is over; card pictures near it are painted first. */
  focusPos: number
  mood: Mood
}

interface Slot {
  mesh: Mesh
  material: ShaderMaterial
  pos: number
  step: number
}

// Cutout pictures are premultiplied and sampled raw: whatever the 2D canvas drew is what reaches the screen.
const CUTOUT_VERTEX = /* glsl */ `
  uniform vec2 uvScale;
  uniform vec2 uvOffset;
  varying vec2 vUv;
  void main() {
    vUv = uv * uvScale + uvOffset;
    #include <begin_vertex>
    #include <project_vertex>
  }
`
const CUTOUT_FRAGMENT = /* glsl */ `
  uniform sampler2D map;
  uniform float alphaCut;
  varying vec2 vUv;
  void main() {
    vec4 texel = texture2D(map, vUv);
    if (texel.a < alphaCut) discard;
    gl_FragColor = texel;
  }
`

function cutoutMaterial(map: Texture, opts: { depthTest?: boolean; depthWrite?: boolean; alphaCut?: number } = {}): ShaderMaterial {
  return new ShaderMaterial({
    uniforms: { map: { value: map }, uvScale: { value: new Vector2(1, 1) }, uvOffset: { value: new Vector2(0, 0) }, alphaCut: { value: opts.alphaCut ?? 0 } },
    vertexShader: CUTOUT_VERTEX,
    fragmentShader: CUTOUT_FRAGMENT,
    transparent: true,
    depthTest: opts.depthTest ?? true,
    depthWrite: opts.depthWrite ?? false,
    blending: CustomBlending,
    blendEquation: AddEquation,
    blendSrc: OneFactor,
    blendDst: OneMinusSrcAlphaFactor,
    blendSrcAlpha: OneFactor,
    blendDstAlpha: OneMinusSrcAlphaFactor
  })
}

const setMap = (material: ShaderMaterial, texture: Texture): void => {
  material.uniforms.map.value = texture
}

/** Plain colour for the ribbon, beads and trail. Drawn without depth testing so the path never sinks into a terrace riser. */
function flatMaterial(color: string | number, params: MeshBasicMaterialParameters = {}): MeshBasicMaterial {
  return new MeshBasicMaterial({ color, depthTest: false, depthWrite: false, side: DoubleSide, ...params })
}

const NO_SCALE = new Matrix4().makeScale(0, 0, 0)

export class PaperWorld {
  readonly root = new Group()
  readonly textures = new CardTextures()

  private steps: readonly TraceStep[] = []
  private layout: SceneLayout | null = null

  private readonly grain = toTexture(paintGrain(), { repeat: true, srgb: true })
  private readonly placeholder = toTexture(paintPlaceholder())
  private readonly shadowTexture = toTexture(paintShadow())
  private readonly avatarTexture = toTexture(paintAvatarSheet())
  private readonly ringTextures = [toTexture(paintRing('#8f86ee', 'rgba(143,134,238,0.85)')), toTexture(paintRing('#7f9cf5', 'rgba(127,156,245,0.7)'))]

  private terrain: Mesh | null = null
  private ribbonRest: Mesh | null = null
  private ribbonDone: Mesh | null = null
  private ribbonSub = 0
  private ribbonSegs = 0

  private readonly cardGeometry = new PlaneGeometry(CARD_W, CARD_H).translate(0, CARD_H / 2, 0)
  private readonly slots: Slot[] = []
  /** Step index → slot, for the cards currently on the stage. */
  private readonly shown = new Map<number, number>()
  private readonly cardShadows: InstancedMesh
  private readonly beadOuter: InstancedMesh
  private readonly beadInner: InstancedMesh
  private readonly ringSelected: Mesh
  private readonly ringHover: Mesh
  private readonly avatar: Mesh
  private readonly groundShadow: Mesh
  private readonly trail: InstancedMesh
  private trailShown = false

  private winLo = -1
  private winHi = -2
  private shadowsDirty = false

  private readonly ray = new Raycaster()
  private readonly ndc = new Vector2()
  private readonly point: Point3 = { x: 0, y: 0, z: 0 }
  private readonly tmpPoint: Point3 = { x: 0, y: 0, z: 0 }
  private readonly matrix = new Matrix4()
  private readonly vec = new Vector3()
  private readonly scaleVec = new Vector3()
  private readonly quat = new Quaternion()
  private readonly color = new Color()

  private readonly onReady = (index: number, texture: Texture): void => {
    const slot = this.shown.get(index)
    if (slot !== undefined) setMap(this.slots[slot].material, texture)
  }

  constructor() {
    for (let i = 0; i < CARD_SLOTS; i++) {
      const material = cutoutMaterial(this.placeholder, { alphaCut: 0.02, depthWrite: true })
      const mesh = new Mesh(this.cardGeometry, material)
      mesh.visible = false
      mesh.matrixAutoUpdate = false
      mesh.renderOrder = 6
      this.slots.push({ mesh, material, pos: -1, step: -1 })
      this.root.add(mesh)
    }

    const flat = new PlaneGeometry(1, 1).rotateX(-Math.PI / 2)
    this.cardShadows = new InstancedMesh(flat, cutoutMaterial(this.shadowTexture), CARD_SLOTS)
    this.cardShadows.instanceMatrix.setUsage(DynamicDrawUsage)
    this.cardShadows.frustumCulled = false
    this.cardShadows.renderOrder = 5
    for (let i = 0; i < CARD_SLOTS; i++) this.cardShadows.setMatrixAt(i, NO_SCALE)
    this.root.add(this.cardShadows)

    const disc = new CircleGeometry(1, 22).rotateX(-Math.PI / 2)
    this.beadOuter = new InstancedMesh(disc, flatMaterial(0xffffff), CARD_SLOTS)
    this.beadInner = new InstancedMesh(disc, flatMaterial(0xffffff), CARD_SLOTS)
    for (const [mesh, order] of [[this.beadOuter, 3], [this.beadInner, 4]] as const) {
      mesh.instanceMatrix.setUsage(DynamicDrawUsage)
      mesh.frustumCulled = false
      mesh.renderOrder = order
      mesh.count = 0
      this.root.add(mesh)
    }

    this.ringSelected = new Mesh(this.cardGeometry, cutoutMaterial(this.ringTextures[0]))
    this.ringHover = new Mesh(this.cardGeometry, cutoutMaterial(this.ringTextures[1]))
    for (const ring of [this.ringSelected, this.ringHover]) {
      ring.visible = false
      ring.renderOrder = 7
      this.root.add(ring)
    }

    this.groundShadow = new Mesh(flat, cutoutMaterial(this.shadowTexture, { depthTest: false }))
    this.groundShadow.renderOrder = 5
    this.groundShadow.frustumCulled = false
    this.groundShadow.visible = false
    this.root.add(this.groundShadow)

    this.trail = new InstancedMesh(new CircleGeometry(1, 14), flatMaterial(PAPER.lavenderDeep, { transparent: true, opacity: 0.85, side: FrontSide }), TRAIL_DOTS)
    this.trail.instanceMatrix.setUsage(DynamicDrawUsage)
    this.trail.frustumCulled = false
    this.trail.renderOrder = 8
    this.trail.visible = false
    this.root.add(this.trail)

    const avatarMaterial = cutoutMaterial(this.avatarTexture, { depthTest: false })
    avatarMaterial.uniforms.uvScale.value.set(0.5, 0.5)
    this.avatar = new Mesh(new PlaneGeometry(AVATAR_SIZE, AVATAR_SIZE), avatarMaterial)
    this.avatar.renderOrder = 10
    this.avatar.frustumCulled = false
    this.avatar.visible = false
    this.root.add(this.avatar)
  }

  /** Cards on the stage right now, for the performance readout. */
  get visibleCards(): number {
    return this.shown.size
  }

  /** The layout the scene was last built from; the frame driver reads this so it never disagrees with what is on stage. */
  get currentLayout(): SceneLayout | null {
    return this.layout
  }

  get currentSteps(): readonly TraceStep[] {
    return this.steps
  }

  // --- data ---------------------------------------------------------------------------------------------------------

  setData(steps: readonly TraceStep[], layout: SceneLayout): void {
    if (steps !== this.steps) this.textures.clear()
    this.steps = steps
    this.layout = layout
    for (let i = 0; i < CARD_SLOTS; i++) this.release(i)
    this.shown.clear()
    this.winLo = -1
    this.winHi = -2
    this.beadOuter.count = 0
    this.beadInner.count = 0
    this.buildTerrain(layout)
    this.buildRibbon(layout)
    this.avatar.visible = layout.order.length > 0
    this.groundShadow.visible = layout.order.length > 0
  }

  private buildTerrain(layout: SceneLayout): void {
    if (this.terrain) {
      this.root.remove(this.terrain)
      this.terrain.geometry.dispose()
      ;(this.terrain.material as MeshBasicMaterial).dispose()
    }
    const lanes = layout.lanes
    const x0 = layout.minX - 6
    const x1 = layout.maxX + 6
    const quads = lanes.length * 3
    const position = new Float32Array(quads * 12)
    const color = new Float32Array(quads * 12)
    const uv = new Float32Array(quads * 8)
    const index = new Uint32Array(quads * 6)
    let q = 0

    // A quad between (y0, z0) and (y1, z1) across the whole width; `low` colours the first edge, `high` the second.
    const quad = (y0: number, z0: number, y1: number, z1: number, low: Color, high: Color, vFrom: 'y' | 'z'): void => {
      const corners: [number, number, number, Color][] = [
        [x0, y0, z0, low],
        [x1, y0, z0, low],
        [x1, y1, z1, high],
        [x0, y1, z1, high]
      ]
      corners.forEach(([x, y, z, c], i) => {
        const v = q * 4 + i
        position.set([x, y, z], v * 3)
        color[v * 3] = c.r
        color[v * 3 + 1] = c.g
        color[v * 3 + 2] = c.b
        uv[v * 2] = x / 4
        uv[v * 2 + 1] = (vFrom === 'y' ? y : z) / 4
      })
      const b = q * 4
      index.set([b, b + 1, b + 2, b, b + 2, b + 3], q * 6)
      q++
    }

    const lip = new Color(PAPER.paper)
    lanes.forEach((lane, i) => {
      const palette = LANE_COLORS[lane.hue]
      const top = new Color(palette.top)
      const back = top.clone().multiplyScalar(0.9)
      const riser = new Color(palette.riser)
      const front = lane.z + 1.2
      const back_ = lane.z - 1.9
      const below = i === 0 ? lane.y - 0.55 : lanes[i - 1].y
      quad(lane.y, front, lane.y, back_, top, back, 'z')
      quad(below, front, lane.y, front, riser, riser, 'y')
      quad(lane.y + 0.004, front, lane.y + 0.004, front - 0.07, lip, lip, 'z')
    })

    const geometry = new BufferGeometry()
    geometry.setAttribute('position', new BufferAttribute(position, 3))
    geometry.setAttribute('color', new BufferAttribute(color, 3))
    geometry.setAttribute('uv', new BufferAttribute(uv, 2))
    geometry.setIndex(new BufferAttribute(index, 1))
    this.terrain = new Mesh(geometry, new MeshBasicMaterial({ map: this.grain, vertexColors: true, side: DoubleSide, toneMapped: false }))
    this.terrain.renderOrder = 0
    this.root.add(this.terrain)
  }

  private buildRibbon(layout: SceneLayout): void {
    for (const mesh of [this.ribbonRest, this.ribbonDone]) {
      if (!mesh) continue
      this.root.remove(mesh)
      mesh.geometry.dispose()
      ;(mesh.material as MeshBasicMaterial).dispose()
    }
    this.ribbonRest = this.ribbonDone = null
    const n = layout.order.length
    this.ribbonSub = 0
    this.ribbonSegs = 0
    if (n < 2) return

    const sub = n <= 600 ? 6 : n <= 2000 ? 4 : n <= 5000 ? 2 : 1
    const samples = (n - 1) * sub + 1
    const hw = 0.075
    const position = new Float32Array(samples * 2 * 3)
    const index = new Uint32Array((samples - 1) * 6)
    const a: Point3 = { x: 0, y: 0, z: 0 }
    const b: Point3 = { x: 0, y: 0, z: 0 }
    const p: Point3 = { x: 0, y: 0, z: 0 }
    for (let k = 0; k < samples; k++) {
      const u = k / sub
      pathPoint(layout, u, p)
      pathPoint(layout, Math.max(0, u - 0.05), a)
      pathPoint(layout, Math.min(n - 1, u + 0.05), b)
      let tx = b.x - a.x
      let tz = b.z - a.z
      const len = Math.hypot(tx, tz) || 1
      tx /= len
      tz /= len
      // Perpendicular on the ground plane.
      position.set([p.x + tz * hw, p.y, p.z - tx * hw, p.x - tz * hw, p.y, p.z + tx * hw], k * 6)
    }
    for (let k = 0; k < samples - 1; k++) {
      const v = k * 2
      index.set([v, v + 1, v + 2, v + 1, v + 3, v + 2], k * 6)
    }
    const positions = new BufferAttribute(position, 3)
    const indices = new BufferAttribute(index, 1)
    const make = (color: string, order: number): Mesh => {
      const geometry = new BufferGeometry()
      geometry.setAttribute('position', positions)
      geometry.setIndex(indices)
      const mesh = new Mesh(geometry, flatMaterial(color))
      mesh.renderOrder = order
      mesh.frustumCulled = false
      this.root.add(mesh)
      return mesh
    }
    this.ribbonRest = make('#cdc8f3', 1)
    this.ribbonDone = make(PAPER.lavenderDeep, 2)
    this.ribbonSub = sub
    this.ribbonSegs = samples - 1
  }

  // --- card pool ----------------------------------------------------------------------------------------------------

  private release(slotIndex: number): void {
    const slot = this.slots[slotIndex]
    if (slot.step !== -1 && this.shown.get(slot.step) === slotIndex) this.shown.delete(slot.step)
    slot.mesh.visible = false
    slot.pos = -1
    slot.step = -1
    this.cardShadows.setMatrixAt(slotIndex, NO_SCALE)
    this.shadowsDirty = true
  }

  private assign(slotIndex: number, pos: number): void {
    const layout = this.layout as SceneLayout
    const slot = this.slots[slotIndex]
    if (slot.step !== -1 && this.shown.get(slot.step) === slotIndex) this.shown.delete(slot.step)
    const stepIndex = layout.order[pos]
    slot.pos = pos
    slot.step = stepIndex
    this.shown.set(stepIndex, slotIndex)

    const rand = rng(stepIndex * 7919 + 13)
    const mesh = slot.mesh
    mesh.position.set(layout.x[pos], layout.y[pos] + 0.02, layout.z[pos] + CARD_DZ)
    mesh.rotation.set(0, (rand() - 0.5) * 0.28, (rand() - 0.5) * 0.05)
    mesh.updateMatrix()
    mesh.updateMatrixWorld(true)
    mesh.visible = true
    setMap(slot.material, this.textures.get(stepIndex) ?? this.placeholder)

    this.vec.set(layout.x[pos] + 0.05, layout.y[pos] + 0.014, layout.z[pos] + CARD_DZ + 0.34)
    this.matrix.compose(this.vec, this.quat.identity(), this.scaleVec.set(2.3, 1, 1.15))
    this.cardShadows.setMatrixAt(slotIndex, this.matrix)
    this.shadowsDirty = true
  }

  private setBeads(lo: number, hi: number): void {
    const layout = this.layout as SceneLayout
    const count = Math.max(0, hi - lo + 1)
    for (let i = 0; i < count; i++) {
      const pos = lo + i
      pathPoint(layout, pos, this.tmpPoint)
      this.vec.set(this.tmpPoint.x, this.tmpPoint.y + 0.06, this.tmpPoint.z)
      this.matrix.compose(this.vec, this.quat.identity(), this.scaleVec.set(0.2, 1, 0.2))
      this.beadOuter.setMatrixAt(i, this.matrix)
      this.vec.y += 0.012
      this.matrix.compose(this.vec, this.quat, this.scaleVec.set(0.115, 1, 0.115))
      this.beadInner.setMatrixAt(i, this.matrix)
      this.beadOuter.setColorAt(i, this.color.set(beadColor(this.steps[layout.order[pos]])))
      this.beadInner.setColorAt(i, this.color.set('#ffffff'))
    }
    this.beadOuter.count = this.beadInner.count = count
    this.beadOuter.instanceMatrix.needsUpdate = this.beadInner.instanceMatrix.needsUpdate = true
    if (this.beadOuter.instanceColor) this.beadOuter.instanceColor.needsUpdate = true
    if (this.beadInner.instanceColor) this.beadInner.instanceColor.needsUpdate = true
  }

  // --- per frame ----------------------------------------------------------------------------------------------------

  /** Brings the scene up to date for one frame. Returns true while card pictures are still being painted. */
  update(f: WorldFrame): boolean {
    const layout = this.layout
    if (!layout || layout.order.length === 0) return false

    // Cards in deeper lanes are shifted sideways on screen by the camera yaw; widen the window to cover them.
    const margin = (layout.maxZ - layout.minZ) * Math.tan(YAW) + 2.6
    let [lo, hi] = windowRange(layout, f.camX - f.half - margin, f.camX + f.half + margin)
    if (hi - lo + 1 > CARD_SLOTS) {
      const mid = (lo + hi) >> 1
      lo = mid - (CARD_SLOTS >> 1)
      hi = lo + CARD_SLOTS - 1
    }

    for (let s = 0; s < CARD_SLOTS; s++) {
      const slot = this.slots[s]
      if (slot.pos !== -1 && (slot.pos < lo || slot.pos > hi)) this.release(s)
    }
    for (let p = lo; p <= hi; p++) {
      const s = p % CARD_SLOTS
      if (this.slots[s].pos !== p) this.assign(s, p)
    }
    if (this.shadowsDirty) {
      this.cardShadows.instanceMatrix.needsUpdate = true
      this.shadowsDirty = false
    }
    if (lo !== this.winLo || hi !== this.winHi) {
      this.winLo = lo
      this.winHi = hi
      this.setBeads(lo, hi)
    }

    this.placeRing(this.ringSelected, f.selectedPos)
    this.placeRing(this.ringHover, f.hoverPos === f.selectedPos ? -1 : f.hoverPos)

    if (this.ribbonDone && this.ribbonSub > 0) {
      const done = Math.min(this.ribbonSegs, Math.floor(Math.max(0, f.u) * this.ribbonSub))
      this.ribbonDone.geometry.setDrawRange(0, done * 6)
    }

    this.updateHead(f, layout)

    const focus = layout.order[Math.min(Math.max(f.focusPos, 0), layout.order.length - 1)] ?? 0
    return this.textures.pump(this.steps, 5, focus, (index) => this.shown.has(index), this.onReady)
  }

  private placeRing(ring: Mesh, pos: number): void {
    const layout = this.layout as SceneLayout
    const slot = pos >= 0 ? this.shown.get(layout.order[pos]) : undefined
    if (slot === undefined) {
      ring.visible = false
      return
    }
    const card = this.slots[slot].mesh
    ring.position.copy(card.position)
    ring.rotation.copy(card.rotation)
    ring.translateZ(0.012)
    ring.visible = true
  }

  private updateHead(f: WorldFrame, layout: SceneLayout): void {
    const p = pathPoint(layout, f.u, this.point)
    const bob = f.playing && !f.reduced ? Math.sin(f.now / 260) * 0.07 : 0
    this.avatar.position.set(p.x, p.y + AVATAR_HOVER + bob, p.z)
    this.avatar.quaternion.copy(f.camera.quaternion)
    const [ox, oy] = MOOD_OFFSET[f.mood]
    ;(this.avatar.material as ShaderMaterial).uniforms.uvOffset.value.set(ox, oy)

    const squeeze = 1 - Math.min(bob, 0) * 0.5
    this.groundShadow.position.set(p.x, p.y + 0.03, p.z)
    this.groundShadow.scale.set(1.55 * squeeze, 1, 0.8 * squeeze)

    const wantTrail = f.playing && !f.reduced && f.u > 0.3
    if (!wantTrail) {
      if (this.trailShown) {
        this.trail.visible = false
        this.trailShown = false
      }
      return
    }
    for (let k = 0; k < TRAIL_DOTS; k++) {
      const uu = f.u - 0.17 * (k + 1)
      if (uu < 0) {
        this.trail.setMatrixAt(k, NO_SCALE)
        continue
      }
      const q = pathPoint(layout, uu, this.tmpPoint)
      this.vec.set(q.x, q.y + AVATAR_HOVER - 0.12 * (k + 1) * 0.5 + bob * 0.5, q.z)
      const s = 0.13 * (1 - k / TRAIL_DOTS)
      this.matrix.compose(this.vec, f.camera.quaternion, this.scaleVec.set(s, s, s))
      this.trail.setMatrixAt(k, this.matrix)
    }
    this.trail.instanceMatrix.needsUpdate = true
    this.trail.visible = true
    this.trailShown = true
  }

  // --- picking ------------------------------------------------------------------------------------------------------

  /** Position of the card under normalised device coordinates, or -1. */
  pick(ndcX: number, ndcY: number, camera: Camera): number {
    if (!this.layout) return -1
    this.ray.setFromCamera(this.ndc.set(ndcX, ndcY), camera)
    let best = -1
    let bestDistance = Infinity
    for (const slot of this.slots) {
      if (!slot.mesh.visible) continue
      const hits = this.ray.intersectObject(slot.mesh, false)
      if (hits.length > 0 && hits[0].distance < bestDistance) {
        bestDistance = hits[0].distance
        best = slot.pos
      }
    }
    return best
  }

  dispose(): void {
    this.textures.clear()
    for (const texture of [this.grain, this.placeholder, this.shadowTexture, this.avatarTexture, ...this.ringTextures]) texture.dispose()
    this.root.traverse((object) => {
      const mesh = object as Mesh
      if (mesh.geometry && mesh.geometry !== this.cardGeometry) mesh.geometry.dispose()
      const material = mesh.material as MeshBasicMaterial | undefined
      material?.dispose()
    })
    this.cardGeometry.dispose()
    this.cardShadows.dispose()
    this.beadOuter.dispose()
    this.beadInner.dispose()
    this.trail.dispose()
  }
}

function beadColor(step: TraceStep | undefined): string {
  if (!step) return PAPER.lavender
  if (step.status === 'failed') return PAPER.coral
  if (step.kind === 'input') return PAPER.amber
  if (step.status === 'unfinished') return PAPER.cardboard
  return PAPER.lavender
}
