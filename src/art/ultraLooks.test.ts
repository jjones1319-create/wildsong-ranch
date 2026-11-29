import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DUEL_FALLBACK_OK, DUEL_REQUIRED_CLIPS, FLY_CLIPS, resolveClipName } from '../art3d/ultra/clips.ts'
import { bodySheenOf, cardAlphaAddsOf, cardEdgeFadeOf, glowFor, glowOf, normalScaleOf, partKind, partVisible, softFinsOf, variantCardsOff, variantEyesDiffer, variantHasOwnOrm, variantOfPart } from '../art3d/ultra/parts.ts'
import { ART } from '../data/tuning.ts'
import { BREED_IDS } from '../data/types.ts'
import { SECRETS } from '../data/secrets.ts'
import { hasGrownForm } from './monster/render.ts'
import { GALLERY3D_TEXT } from '../data/text/gallery3d.ts'
import { buildTagOf, GALLERY_IDS, galleryLook, isGalleryId, isUltraId, looksFromQuery, ULTRA_EXTRAS, ULTRA_IDS, ULTRA_LOOKS, ultraExtra, ultraHeightPct, ultraIdFor, ultraVariant, versionedUrl } from './ultraLooks.ts'

/**
 * Art 2.1 Ultra registry (src/art/ultraLooks.ts): every breed listed has shipped, with what Battle 3D and the 3D Gallery
 * need, inside the budgets (ART_2_DETAIL §5.1): ≤ 100k triangles and ≤ 8 MB; the Lite copy ≤ 12k triangles, ≤ 1.5 MB.
 * A look fitted to its pictures (tools/blender/monsters/fit/, Nov 21–22) carries its own Ultra budget in the sidecar's
 * `budgetOverride` (tools/art/ultra.ts budgetOf; the owner: "stop using the phone as a limitation"), held to a hard
 * ceiling so a typo can't wave anything through.
 */

const PUBLIC = 'public'
const MB = 1024 * 1024

interface Sidecar {
  glow?: unknown
  cards?: unknown
  normal?: unknown
  fins?: unknown
  heightUnits?: number
  build?: unknown
  clips?: Record<string, unknown>
  variants?: Record<string, { holder?: string; meshes?: string[]; orm?: unknown; glow?: unknown; cards?: boolean }>
  lite?: { file?: string; build?: string }
  budgetOverride?: Record<string, unknown>
}

/** The ceiling no fitted look's own budget may pass: a flagship phone's share for one monster. */
const FITTED_CEILING = { triangles: 400_000, bytes: 32 * MB }

/** The Ultra budget a look is held to: ≤ 100k triangles and ≤ 8 MB, or its fitted `budgetOverride` (up to the ceiling). */
function ultraBudget(side: Sidecar): { triangles: number; bytes: number } {
  const o = side.budgetOverride ?? {}
  const pick = (v: unknown, base: number, max: number): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(v, max) : base)
  return { triangles: pick(o.triangles, 100_000, FITTED_CEILING.triangles), bytes: pick(o.downloadBytes, 8 * MB, FITTED_CEILING.bytes) }
}

interface GlbJson {
  nodes?: { name?: string; mesh?: number }[]
  meshes?: { name?: string; primitives: { indices?: number; mode?: number; attributes: Record<string, number>; material?: number }[] }[]
  materials?: { name?: string; pbrMetallicRoughness?: { metallicRoughnessTexture?: { index: number } }; occlusionTexture?: { index: number } }[]
  accessors?: { count: number }[]
  animations?: { name?: string }[]
}

/** The JSON chunk of a .glb (the scene graph, accessors and animations; the buffers stay compressed). */
function glbJson(path: string): GlbJson {
  const b = readFileSync(path)
  expect(b.readUInt32LE(0), `${path} is a glb`).toBe(0x46546c67)
  const len = b.readUInt32LE(12)
  expect(b.readUInt32LE(16)).toBe(0x4e4f534a)
  return JSON.parse(b.subarray(20, 20 + len).toString('utf8')) as GlbJson
}

/** Triangles drawn by every mesh of a glb (the hidden variant holders included, as the pipeline's budget counts them). */
function triangles(j: GlbJson): number {
  let n = 0
  for (const m of j.meshes ?? []) {
    for (const p of m.primitives) {
      if ((p.mode ?? 4) !== 4) continue
      const acc = p.indices !== undefined ? j.accessors![p.indices]! : j.accessors![p.attributes.POSITION!]!
      n += acc.count / 3
    }
  }
  return Math.round(n)
}

/** The ORM texture (metallicRoughness) index of a mesh's first primitive's material, by mesh name. */
function ormTextureOf(j: GlbJson, mesh: string): number | undefined {
  const m = (j.meshes ?? []).find((x) => x.name === mesh)
  const mat = m?.primitives[0]?.material
  return mat === undefined ? undefined : j.materials?.[mat]?.pbrMetallicRoughness?.metallicRoughnessTexture?.index
}

const names = (j: GlbJson) => new Set([...(j.nodes ?? []).map((n) => n.name ?? ''), ...(j.meshes ?? []).map((m) => m.name ?? '')])
const sha10 = (path: string) => createHash('sha1').update(readFileSync(path)).digest('hex').slice(0, 10)

describe('the Ultra registry (Art 2.1)', () => {
  it('lists Puddlepup first, real breeds and their grown forms, each once, named by their files', () => {
    expect(ULTRA_IDS[0]).toBe('puddlepup')
    expect(new Set(ULTRA_IDS).size).toBe(ULTRA_IDS.length)
    for (const id of ULTRA_IDS) {
      const look = ULTRA_LOOKS[id]!
      expect(look.id).toBe(id)
      expect(BREED_IDS).toContain(look.breed)
      // a young (or only) form is its breed's id; a grown form is <breed>-grown, for a breed that has one
      if (look.stage === 'grown') {
        expect(id).toBe(`${look.breed}-grown`)
        expect(hasGrownForm(look.breed), `${look.breed} has no grown form`).toBe(true)
      } else expect(id).toBe(look.breed)
      expect(look.glb).toBe(`models/monsters-ultra/${id}.glb`)
      expect(look.heightUnits).toBeGreaterThan(0)
      // its variants are its breed's secret variants
      for (const v of look.variants) expect(SECRETS.find((s) => s.id === v)?.breed).toBe(look.breed)
    }
    expect(ultraHeightPct(ULTRA_LOOKS.puddlepup!)).toBe(100)
  })

  for (const breed of ULTRA_IDS) {
    const look = ULTRA_LOOKS[breed]!
    describe(breed, () => {
      const glbPath = join(PUBLIC, look.glb)
      const metaPath = join(PUBLIC, look.meta)

      it('has its files in public/', () => {
        expect(existsSync(glbPath), look.glb).toBe(true)
        expect(existsSync(metaPath), look.meta).toBe(true)
        expect(existsSync(join(PUBLIC, look.lite.glb)), look.lite.glb).toBe(true)
        if (look.fallback) for (const f of [look.fallback.glb, look.fallback.meta]) expect(existsSync(join(PUBLIC, f)), f).toBe(true)
      })

      it('its sidecar has every clip Battle 3D plays, its scale and a build tag that matches the file', () => {
        const side = JSON.parse(readFileSync(metaPath, 'utf8')) as Sidecar
        // its true size: the registry's height is the recipe's (the sidecar's)
        expect(side.heightUnits).toBe(look.heightUnits)
        const has = (c: string) => Object.prototype.hasOwnProperty.call(side.clips ?? {}, c)
        for (const c of DUEL_REQUIRED_CLIPS) expect(has(c), `${breed} lacks ${c}`).toBe(true)
        for (const c of DUEL_FALLBACK_OK) expect(resolveClipName(has, c), `${breed}: nothing for ${c}`).not.toBeNull()
        // the glb really holds them, by the same names
        const anims = new Set((glbJson(glbPath).animations ?? []).map((a) => a.name))
        for (const c of DUEL_REQUIRED_CLIPS) expect(anims.has(c), `${breed}.glb lacks the ${c} clip`).toBe(true)
        if (typeof side.build === 'string') expect(side.build).toBe(sha10(glbPath))
      })

      it('flies with all four flying clips or none (a part set would ground it), in its Ultra and Lite files alike', () => {
        const side = JSON.parse(readFileSync(metaPath, 'utf8')) as Sidecar
        const listed = FLY_CLIPS.filter((c) => Object.prototype.hasOwnProperty.call(side.clips ?? {}, c))
        expect(listed.length === 0 || listed.length === FLY_CLIPS.length, `${breed}.json lists only ${listed.join(', ')}`).toBe(true)
        if (!listed.length) return
        const files = new Set([glbPath, join(PUBLIC, look.lite.glb)])
        if (side.lite?.file) files.add(join(PUBLIC, look.glb.slice(0, look.glb.lastIndexOf('/') + 1), side.lite.file))
        for (const f of files) {
          const anims = new Set((glbJson(f).animations ?? []).map((a) => a.name))
          for (const c of FLY_CLIPS) expect(anims.has(c), `${f} lacks ${c}`).toBe(true)
        }
      })

      it('a normal entry (when it has one) has a usable scale', () => {
        const side = JSON.parse(readFileSync(metaPath, 'utf8')) as Sidecar
        if (side.normal === undefined || (side.normal as { scale?: unknown }).scale === undefined) return
        expect(normalScaleOf(side), `${breed}.json normal ${JSON.stringify(side.normal)}`).not.toBeNull()
      })

      it('a body entry (when it has one) has a usable sheen', () => {
        const side = JSON.parse(readFileSync(metaPath, 'utf8')) as Sidecar & { body?: { sheen?: unknown } }
        if (side.body === undefined || side.body.sheen === undefined) return
        expect(bodySheenOf(side), `${breed}.json body ${JSON.stringify(side.body)}`).not.toBeNull()
      })

      it('a cards entry (when it has one) has a usable edge fade', () => {
        const side = JSON.parse(readFileSync(metaPath, 'utf8')) as Sidecar
        if (side.cards === undefined || (side.cards as { edgeFade?: unknown }).edgeFade === undefined) return
        expect(cardEdgeFadeOf(side), `${breed}.json cards ${JSON.stringify(side.cards)}`).not.toBeNull()
      })

      it('a glow entry (when it has one) has a usable strength and tint', () => {
        const side = JSON.parse(readFileSync(metaPath, 'utf8')) as Sidecar
        if (side.glow === undefined) return
        const g = glowOf(side, ART.ultra.film.glow.maxStrength)
        expect(g, `${breed}.json glow ${JSON.stringify(side.glow)}`).not.toBeNull()
        expect(g!.strength).toBeGreaterThan(0)
        if (side.fins !== undefined) expect(typeof (side.fins as { soft?: unknown }).soft === 'boolean' || (side.fins as { soft?: unknown }).soft === undefined).toBe(true)
      })

      it("a variant's own ORM (when it has one) rides on its holder, apart from the shared one, with a usable glow", () => {
        const side = JSON.parse(readFileSync(metaPath, 'utf8')) as Sidecar
        const j = glbJson(glbPath)
        const body = ormTextureOf(j, 'lo_body')
        for (const [vid, v] of Object.entries(side.variants ?? {})) {
          if (!variantHasOwnOrm(side, vid)) {
            expect(v.orm === undefined || v.orm === false, `${breed}.json ${vid} orm ${JSON.stringify(v.orm)}`).toBe(true)
            continue
          }
          const held = ormTextureOf(j, v.holder ?? `__variant_${vid}`)
          expect(held, `${breed}.glb: the ${vid} holder has no ORM`).toBeDefined()
          expect(held, `${breed}.glb: the ${vid} holder shares the body's ORM`).not.toBe(body)
          if (v.glow !== undefined && v.glow !== null) expect(glowFor(side, vid, ART.ultra.film.glow.maxStrength), `${breed}.json ${vid} glow`).not.toBeNull()
        }
      })

      it('holds each variant the registry lists, and each variant own props show only with it', () => {
        const side = JSON.parse(readFileSync(metaPath, 'utf8')) as Sidecar
        const j = glbJson(glbPath)
        const nodes = names(j)
        for (const v of look.variants) {
          expect(side.variants?.[v], `${breed}.json lacks ${v}`).toBeTruthy()
          expect(nodes.has(side.variants![v]!.holder ?? `__variant_${v}`), `${breed}.glb lacks the ${v} holder`).toBe(true)
        }
        for (const [vid, v] of Object.entries(side.variants ?? {})) {
          for (const m of v.meshes ?? []) {
            expect(nodes.has(m), `${breed}.glb lacks ${m} (${vid})`).toBe(true)
            expect(partVisible(m, null, side.variants), `${m} shows on the usual look`).toBe(false)
            expect(partVisible(m, vid, side.variants), `${m} hides on ${vid}`).toBe(true)
          }
        }
        // a variant without fur cards (VARIANT_CARDS_OFF) hides them, and only on itself
        for (const [vid, v] of Object.entries(side.variants ?? {})) {
          expect(v.cards === undefined || v.cards === false, `${breed}.json ${vid} cards ${JSON.stringify(v.cards)}`).toBe(true)
          if (v.cards === false && nodes.has('lo_cards')) {
            expect(partVisible('lo_cards', vid, side.variants), `lo_cards shows on ${vid}`).toBe(false)
            expect(partVisible('lo_cards', null, side.variants), 'lo_cards hides on the usual look').toBe(true)
          }
        }
        // every variant-only prop (lo_props_<short>) is hidden on the usual look; the always-worn parts show
        for (const n of nodes) {
          if (/^lo_props_/.test(n) && !/^lo_props_\d+$/.test(n)) expect(partVisible(n, null, side.variants), `${n} shows on the usual look`).toBe(false)
          if (/^lo_(body|eyes|fins|cards|tuft|props)$/.test(n)) expect(partVisible(n, null, side.variants)).toBe(true)
        }
      })

      it('fits the Ultra budget: ≤ 100k triangles, ≤ 8 MB (or its fitted budgetOverride)', () => {
        const budget = ultraBudget(JSON.parse(readFileSync(metaPath, 'utf8')) as Sidecar)
        expect(triangles(glbJson(glbPath))).toBeLessThanOrEqual(budget.triangles)
        expect(statSync(glbPath).size).toBeLessThanOrEqual(budget.bytes)
      })

      it('its Lite copy (where it has one) fits ≤ 12k triangles and ≤ 1.5 MB, with the same clips', () => {
        const side = JSON.parse(readFileSync(metaPath, 'utf8')) as Sidecar
        const lites = new Set<string>([join(PUBLIC, look.lite.glb)])
        if (side.lite?.file) lites.add(join(PUBLIC, look.glb.slice(0, look.glb.lastIndexOf('/') + 1), side.lite.file))
        for (const p of lites) {
          expect(existsSync(p), p).toBe(true)
          const j = glbJson(p)
          expect(triangles(j), p).toBeLessThanOrEqual(12_000)
          expect(statSync(p).size, p).toBeLessThanOrEqual(1.5 * MB)
          const anims = new Set((j.animations ?? []).map((a) => a.name))
          for (const c of DUEL_REQUIRED_CLIPS) expect(anims.has(c), `${p} lacks ${c}`).toBe(true)
          if (side.lite?.file && typeof side.lite.build === 'string' && p.endsWith(side.lite.file)) expect(side.lite.build).toBe(sha10(p))
        }
      })
    })
  }
})

describe('Gallery extras (ULTRA_EXTRAS: models that never battle, shown only in the 3D Gallery)', () => {
  it('stay out of the registry (no Battle 3D chip, no ranch portrait), each listed right after its look', () => {
    const ids = Object.keys(ULTRA_EXTRAS)
    // the Gallery lists the registry in order with the extras slotted in
    expect(GALLERY_IDS.filter((id) => !ultraExtra(id))).toEqual(ULTRA_IDS)
    expect(GALLERY_IDS.length).toBe(ULTRA_IDS.length + ids.length)
    expect(new Set(GALLERY_IDS).size).toBe(GALLERY_IDS.length)
    for (const id of ids) {
      const x = ULTRA_EXTRAS[id]!
      expect(x.id).toBe(id)
      expect(isUltraId(id), `${id} is in ULTRA_LOOKS`).toBe(false)
      expect(isGalleryId(id)).toBe(true)
      expect(galleryLook(id)).toBe(x)
      expect(BREED_IDS).toContain(x.breed)
      expect(isUltraId(x.after), `${id} follows ${x.after}, which is not a registry look`).toBe(true)
      // right after its look (after any other extra of the same look)
      const at = GALLERY_IDS.indexOf(id)
      const from = GALLERY_IDS.indexOf(x.after)
      expect(at).toBeGreaterThan(from)
      for (const between of GALLERY_IDS.slice(from + 1, at)) expect(ultraExtra(between)?.after).toBe(x.after)
      expect(x.glb).toBe(`models/monsters-ultra/${id}.glb`)
      expect(x.meta).toBe(`models/monsters-ultra/${id}.json`)
      expect(x.lite.glb).toBe(`models/monsters-ultra/${id}.lite.glb`)
      // its moves, named for the buttons; loops and holds are among them
      expect(new Set(x.clips).size).toBe(x.clips.length)
      for (const c of [...x.loops, ...x.holds]) expect(x.clips).toContain(c)
      for (const c of x.clips) expect((GALLERY3D_TEXT.clips as Record<string, string>)[c], `no button words for ${c}`).toBeTruthy()
      expect(GALLERY3D_TEXT.extras[x.kind].name('Nibblegrub')).toBeTruthy()
    }
  })

  it("Nibblegrub's cocoon: after Nibblegrub, 148 units tall, idle, wriggle, split (held open) and blink, no variants", () => {
    const c = ULTRA_EXTRAS['nibblegrub-cocoon']!
    expect(GALLERY_IDS[GALLERY_IDS.indexOf('nibblegrub') + 1]).toBe('nibblegrub-cocoon')
    expect(c.breed).toBe('nibblegrub')
    expect(c.heightUnits).toBe(148)
    expect(ultraHeightPct(c)).toBeCloseTo(98.67, 2)
    expect([...c.clips]).toEqual(['idle', 'wriggle', 'split', 'blink'])
    expect([...c.loops]).toEqual(['idle', 'wriggle'])
    expect([...c.holds]).toEqual(['split'])
    expect(c.variants).toEqual([])
    expect(GALLERY3D_TEXT.extras[c.kind].name('Nibblegrub')).toBe("Nibblegrub's cocoon")
    // Battle 3D and the ranch never pick it
    expect(ultraIdFor('nibblegrub', false)).toBe(isUltraId('nibblegrub') ? 'nibblegrub' : null)
    expect(ultraIdFor('nibblegrub', true)).toBe(isUltraId('nibblegrub') ? 'nibblegrub' : null)
    expect(looksFromQuery('?a=nibblegrub-cocoon&b=nibblegrub-cocoon')).toEqual(['puddlepup', 'puddlepup'])
    expect(ultraVariant('nibblegrub-cocoon', 'syrup-nibblegrub')).toBeNull()
  })

  it('the helpers: extras by own id only, registry looks still themselves', () => {
    expect(ultraExtra('puddlepup')).toBeNull()
    expect(ultraExtra('toString')).toBeNull()
    expect(ultraExtra(null)).toBeNull()
    expect(isGalleryId('toString')).toBe(false)
    expect(isGalleryId('puddlepup')).toBe(true)
    expect(galleryLook('puddlepup')).toBe(ULTRA_LOOKS.puddlepup)
    expect(galleryLook('not-a-look')).toBeNull()
  })

  for (const id of Object.keys(ULTRA_EXTRAS)) {
    const x = ULTRA_EXTRAS[id]!
    describe(id, () => {
      const glbPath = join(PUBLIC, x.glb)
      const metaPath = join(PUBLIC, x.meta)
      const litePath = join(PUBLIC, x.lite.glb)
      const side = () => JSON.parse(readFileSync(metaPath, 'utf8')) as Sidecar & { clips?: Record<string, { loop?: boolean; hold?: boolean; markers?: { name: string; t: number }[] }> }

      it('has its files in public/ and a sidecar that parses, with its height and a build tag that matches the file', () => {
        for (const p of [glbPath, metaPath, litePath]) expect(existsSync(p), p).toBe(true)
        const s = side()
        expect(s.heightUnits).toBe(x.heightUnits)
        expect(Object.keys(s.variants ?? {})).toEqual([...x.variants])
        if (typeof s.build === 'string') expect(s.build).toBe(sha10(glbPath))
        if (s.lite?.file) expect(join(PUBLIC, x.glb.slice(0, x.glb.lastIndexOf('/') + 1), s.lite.file)).toBe(litePath)
        if (typeof s.lite?.build === 'string') expect(s.lite.build).toBe(sha10(litePath))
      })

      it('its sidecar and both files hold exactly its moves; its loops loop and its held moves hold', () => {
        const s = side()
        const listed = s.clips ?? {}
        expect(new Set(Object.keys(listed))).toEqual(new Set(x.clips))
        for (const c of x.clips) {
          expect(listed[c]?.loop === true, `${id}.json ${c} loop`).toBe(x.loops.includes(c))
          expect(listed[c]?.hold === true, `${id}.json ${c} hold`).toBe(x.holds.includes(c))
        }
        for (const f of [glbPath, litePath]) {
          const anims = new Set((glbJson(f).animations ?? []).map((a) => a.name))
          for (const c of x.clips) expect(anims.has(c), `${f} lacks the ${c} clip`).toBe(true)
        }
        if (id === 'nibblegrub-cocoon') expect(listed.split?.markers?.some((m) => m.name === 'split'), 'the split clip has its split marker').toBe(true)
      })

      it('its film entries (glow, normal, body sheen, when it has them) are usable', () => {
        const s = side() as Sidecar & { body?: { sheen?: unknown } }
        if (s.glow !== undefined) expect(glowOf(s, ART.ultra.film.glow.maxStrength)).not.toBeNull()
        if ((s.normal as { scale?: unknown } | undefined)?.scale !== undefined) expect(normalScaleOf(s)).not.toBeNull()
        if (s.body?.sheen !== undefined) expect(bodySheenOf(s)).not.toBeNull()
      })

      it('fits the Ultra budget (≤ 100k triangles, ≤ 8 MB) and its Lite copy the Lite one (≤ 12k triangles, ≤ 1.5 MB)', () => {
        expect(triangles(glbJson(glbPath))).toBeLessThanOrEqual(100_000)
        expect(statSync(glbPath).size).toBeLessThanOrEqual(8 * MB)
        expect(triangles(glbJson(litePath))).toBeLessThanOrEqual(12_000)
        expect(statSync(litePath).size).toBeLessThanOrEqual(1.5 * MB)
      })
    })
  }
})

describe('the registry helpers', () => {
  it('build tags: the pipeline short hash, never the old statistics object', () => {
    expect(buildTagOf({ build: '3f9a0c11be' })).toBe('3f9a0c11be')
    expect(buildTagOf({ build: { cards: { total: 2199 } } })).toBeNull()
    expect(buildTagOf(null)).toBeNull()
    expect(buildTagOf({ build: 'bad tag with spaces' })).toBeNull()
  })

  it('versioned model URLs', () => {
    expect(versionedUrl('/wildsong-ranch/models/monsters-ultra/puddlepup.glb', 'abc123')).toBe('/wildsong-ranch/models/monsters-ultra/puddlepup.glb?v=abc123')
    expect(versionedUrl('/x.glb?a=1', 'b')).toBe('/x.glb?a=1&v=b')
    expect(versionedUrl('/x.glb', null)).toBe('/x.glb')
  })

  it('reads the fighters from ?a=&b=, Puddlepup for anything else', () => {
    expect(looksFromQuery('')).toEqual(['puddlepup', 'puddlepup'])
    expect(looksFromQuery('?a=nothing&b=PUDDLEPUP')).toEqual(['puddlepup', 'puddlepup'])
    const other = ULTRA_IDS[ULTRA_IDS.length - 1]!
    expect(looksFromQuery(`?a=${other}&b=puddlepup`)).toEqual([other, 'puddlepup'])
    expect(isUltraId('puddlepup')).toBe(true)
    expect(isUltraId('not-a-breed')).toBe(false)
    expect(isUltraId(null)).toBe(false)
    expect(isUltraId('toString')).toBe(false)
  })

  it('a monster shows its grown look when it has grown and the registry has one, else its breed', () => {
    expect(ultraIdFor('puddlepup', false)).toBe('puddlepup')
    expect(ultraIdFor('puddlepup', true)).toBe('puddlepup')
    expect(ultraIdFor('frostlance', false)).toBe(isUltraId('frostlance') ? 'frostlance' : null)
    for (const id of ULTRA_IDS) {
      const look = ULTRA_LOOKS[id]!
      if (look.stage === 'grown') expect(ultraIdFor(look.breed, true)).toBe(id)
    }
  })

  it('a variant shows only on its own breed', () => {
    expect(ultraVariant('puddlepup', 'songheart-puddlepup')).toBe('songheart-puddlepup')
    expect(ultraVariant('puddlepup', 'town-crier-tumblefox')).toBeNull()
    expect(ultraVariant('puddlepup', null)).toBeNull()
  })
})

describe('Ultra parts (tools/art/ultra.ts names)', () => {
  const variants = { 'town-crier-tumblefox': { meshes: ['lo_props_town-crier'] }, 'glitch-tumblefox': {} }

  it('gives every part its film material, any part may be missing, props are body without sheen', () => {
    const meshes = { lo_body: 'body', lo_eyes: 'eye', lo_fins: 'fin', lo_cards: 'card', lo_tuft: 'lock' }
    expect(partKind('lo_body', meshes)).toBe('body')
    expect(partKind('lo_body001', meshes)).toBe('body')
    expect(partKind('lo_cards', meshes)).toBe('card')
    expect(partKind('lo_eyes', meshes)).toBe('eye')
    expect(partKind('lo_tuft', {})).toBe('lock')
    expect(partKind('lo_paw')).toBe('body')
    expect(partKind('lo_props')).toBe('prop')
    expect(partKind('lo_props_town-crier', { ...meshes, 'lo_props_town-crier': 'prop' })).toBe('prop')
    expect(partKind('lo_props_town-crier')).toBe('prop')
    expect(partKind('lo_mane')).toBe('body')
    expect(partKind('Armature')).toBeNull()
  })

  it('reads a glow entry: a strength in range, a #rrggbb tint (linear) or none; anything else is no glow', () => {
    const max = ART.ultra.film.glow.maxStrength
    expect(glowOf({ glow: { strength: 2, tint: null } }, max)).toEqual({ strength: 2, tint: null })
    const t = glowOf({ glow: { strength: 1.5, tint: '#ffffff' } }, max)!
    expect(t.tint).toEqual([1, 1, 1])
    expect(glowOf({ glow: { strength: 1, tint: '#808080' } }, max)!.tint![0]).toBeCloseTo(0.2159, 3)
    expect(glowOf({}, max)).toBeNull()
    expect(glowOf({ glow: { strength: 0 } }, max)).toBeNull()
    expect(glowOf({ glow: { strength: max + 1 } }, max)).toBeNull()
    expect(glowOf({ glow: { strength: '2' } }, max)).toBeNull()
    expect(glowOf({ glow: { strength: 2, tint: 'gold' } }, max)).toBeNull()
    // Nov 14 (opt-in): a twinkle share in [0, 1]; without one (or out of range) the spec is as before
    expect(glowOf({ glow: { strength: 2, tint: null, twinkle: 0 } }, max)).toEqual({ strength: 2, tint: null, twinkle: 0 })
    expect(glowOf({ glow: { strength: 1.5, tint: '#ffffff', twinkle: 0.5 } }, max)!.twinkle).toBe(0.5)
    expect(glowOf({ glow: { strength: 2, tint: null, twinkle: 3 } }, max)).toEqual({ strength: 2, tint: null })
    expect(softFinsOf({ fins: { soft: true } })).toBe(true)
    expect(normalScaleOf({ normal: { scale: 1.2 } })).toBe(1.2)
    expect(normalScaleOf({ normal: { scale: 2 } })).toBe(2)
    expect(normalScaleOf({})).toBeNull()
    expect(normalScaleOf({ normal: { scale: 0 } })).toBeNull()
    expect(normalScaleOf({ normal: { scale: 2.5 } })).toBeNull()
    expect(normalScaleOf({ normal: { scale: Number.NaN } })).toBeNull()
    expect(normalScaleOf({ normal: { scale: '1' } })).toBeNull()
    expect(cardEdgeFadeOf({ cards: { edgeFade: [0.1, 0.4] } })).toEqual([0.1, 0.4])
    expect(cardEdgeFadeOf({})).toBeNull()
    expect(cardAlphaAddsOf({ cards: { alphaAdds: true } })).toBe(true)
    expect(cardAlphaAddsOf({ cards: { alphaAdds: 1 } })).toBe(false)
    expect(cardAlphaAddsOf({})).toBe(false)
    expect(cardEdgeFadeOf({ cards: { edgeFade: [0.5, 0.2] } })).toBeNull()
    expect(cardEdgeFadeOf({ cards: { edgeFade: [-0.1, 0.4] } })).toBeNull()
    expect(cardEdgeFadeOf({ cards: { edgeFade: [0.1, 1.2] } })).toBeNull()
    expect(cardEdgeFadeOf({ cards: { edgeFade: ['0.1', 0.4] } })).toBeNull()
    expect(softFinsOf({})).toBe(false)
  })

  it('a variant without fur cards hides lo_cards (and its GLTFLoader copies) only on itself', () => {
    const variants = { 'granite-x': { cards: false }, 'moss-x': {} }
    expect(variantCardsOff('granite-x', variants)).toBe(true)
    expect(variantCardsOff('moss-x', variants)).toBe(false)
    expect(variantCardsOff(null, variants)).toBe(false)
    for (const n of ['lo_cards', 'lo_cards_1']) {
      expect(partVisible(n, 'granite-x', variants)).toBe(false)
      expect(partVisible(n, 'moss-x', variants)).toBe(true)
      expect(partVisible(n, null, variants)).toBe(true)
    }
    expect(partVisible('lo_body', 'granite-x', variants)).toBe(true)
    expect(partVisible('lo_tuft', 'granite-x', variants)).toBe(true)
  })

  it("a variant with its own ORM glows by its own entry (null: not at all); every other look by the breed's", () => {
    const max = ART.ultra.film.glow.maxStrength
    const side = { glow: { strength: 1, tint: null }, variants: { a: { orm: true, glow: { strength: 2, tint: null } }, b: { orm: true, glow: null }, c: { orm: true }, d: {} } }
    expect(variantHasOwnOrm(side, 'a')).toBe(true)
    expect(variantHasOwnOrm(side, 'd')).toBe(false)
    expect(variantHasOwnOrm(side, null)).toBe(false)
    expect(variantHasOwnOrm({ variants: { a: { orm: 'atlas_a_orm.png' } } }, 'a')).toBe(false)
    expect(glowFor(side, 'a', max)!.strength).toBe(2)
    expect(glowFor(side, 'b', max)).toBeNull()
    expect(glowFor(side, 'c', max)!.strength).toBe(1)
    expect(glowFor(side, 'd', max)!.strength).toBe(1)
    expect(glowFor(side, null, max)!.strength).toBe(1)
    expect(glowFor({ variants: { a: { orm: true, glow: { strength: 1.5, tint: null } } } }, 'a', max)!.strength).toBe(1.5)
    expect(glowFor({ variants: { a: { orm: true, glow: { strength: 1.5, tint: null } } } }, null, max)).toBeNull()
  })

  it("a variant's eyes take its own atlas only when its eye colour differs from the usual look's", () => {
    const side = { palette: { eye: '#FFD15C' }, variants: { bonfire: { eyeColor: '#FFF0A8' }, same: { eyeColor: '#ffd15c' }, none: {} } }
    expect(variantEyesDiffer(side, 'bonfire')).toBe(true)
    expect(variantEyesDiffer(side, 'same')).toBe(false)
    expect(variantEyesDiffer(side, 'none')).toBe(false)
    expect(variantEyesDiffer(side, null)).toBe(false)
    expect(variantEyesDiffer({ variants: { bonfire: { eyeColor: '#FFF0A8' } } }, 'bonfire')).toBe(false)
  })

  it("a variant's own props show only with it; the always-worn props and the body always", () => {
    expect(variantOfPart('lo_props_town-crier', variants)).toBe('town-crier-tumblefox')
    expect(variantOfPart('lo_props_town-crier_1', variants)).toBe('town-crier-tumblefox')
    expect(variantOfPart('lo_props', variants)).toBeNull()
    expect(variantOfPart('lo_props_1', variants)).toBeNull()
    expect(variantOfPart('lo_props_glitch', variants)).toBe('glitch-tumblefox')
    expect(variantOfPart('lo_props_unknown', variants)).toBe('?')
    expect(partVisible('lo_props_town-crier', null, variants)).toBe(false)
    expect(partVisible('lo_props_town-crier', 'glitch-tumblefox', variants)).toBe(false)
    expect(partVisible('lo_props_town-crier', 'town-crier-tumblefox', variants)).toBe(true)
    expect(partVisible('lo_props_unknown', null, variants)).toBe(false)
    expect(partVisible('lo_props', null, variants)).toBe(true)
    expect(partVisible('lo_body', 'glitch-tumblefox', variants)).toBe(true)
    expect(partVisible('__variant_glitch-tumblefox', 'glitch-tumblefox', variants)).toBe(false)
  })
})
