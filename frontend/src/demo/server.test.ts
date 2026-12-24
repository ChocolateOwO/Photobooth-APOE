import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { FrameMenu } from '../shared/api/client'
import type { EventProfile } from '../shared/api/adminClient'
import type { ComposeJob } from './compose'
import { lzw } from './gif'
import { DemoServer, type Catalogue, type Store } from './server'

const plan = {
  frame_id: 'f1', template_key: 'strip', layout_label: '2×6', captures: 2, outputs: 2, photos_per_output: 1,
  output_capture_groups: [[1], [2]], output_label: '2 strips', photo_slot: { width: 30, height: 20 },
}
const settings = {
  name: 'Demo', title: 'Welcome', enabled_layouts: ['strip'], hidden_frames: [], retakes_per_photo: 1,
  theme: { tokens: { background: '#000000' }, source: 'preset', preset: 'a', palette: [] },
}
const data = {
  templates: [], frames: [], policies: [], housekeeping: { revision: 1 },
  version: { app_version: '1' },
  specs: {
    strip: {
      width_px: 100, height_px: 200, output_capture_groups: [[1], [2]],
      slots: [{ index: 1, x: 5, y: 6, w: 30, h: 20 }],
    },
  },
  decorations: {
    max_stickers_per_photo: 5,
    filters: [{ key: 'none', label: 'None', matrix: [] }, { key: 'bw', label: 'B/W', matrix: [1, 2] }],
    stickers: [{ key: 'heart', label: 'Heart', url: '', width: 1, height: 1 }],
  },
  menu: { frames: [{ id: 'f1', name: 'Frame', plan, preview_url: '' }], wait_look: {} },
  profile: {
    id: 'p1', settings, is_active: true, revision: 1, created_at: '', updated_at: '', deleted_at: null,
  },
} as unknown as Catalogue

let kept: Map<string, unknown>
let jobs: ComposeJob[]
let server: DemoServer

function start() {
  const store: Store = {
    get: async (key) => kept.get(key),
    put: async (key, value) => void kept.set(key, structuredClone(value)),
    clear: async (prefix) => [...kept.keys()].filter((k) => k.startsWith(prefix)).forEach((k) => kept.delete(k)),
  }
  const tools = {
    compose: async (job: ComposeJob) => {
      jobs.push(job)
      return new Blob(['made'], { type: 'image/jpeg' })
    },
    animate: async () => new Blob(['gif']),
    sizeOf: async () => ({ width: 1, height: 1 }),
  }
  return new DemoServer(data, store, tools, async (name) => new Response(name))
}

async function call(method: string, path: string, body?: unknown) {
  const response = await server.handle({
    method, url: `https://demo.test${path}`, json: async () => body, formData: async () => body,
  } as unknown as Request)
  return { status: response.status, body: response.status === 204 ? null : await response.json() }
}

function photo(shot: number, key: string, attempt = 1) {
  const form = new Map<string, unknown>([
    ['shot_index', String(shot)], ['attempt_no', String(attempt)], ['idempotency_key', key],
    ['file', { arrayBuffer: async () => new ArrayBuffer(2) }],
  ])
  return form
}

beforeEach(() => {
  kept = new Map()
  jobs = []
  server = start()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('the GitHub Pages demo server', () => {
  it('ends a visit whose tab was closed, photos and all, but not one still in use', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const { id } = (await call('POST', '/api/booth/sessions', { idempotency_key: 'k1' })).body
    await call('POST', `/api/booth/sessions/${id}/frame`, { frame_id: 'f1' })
    await call('POST', `/api/booth/sessions/${id}/captures`, photo(1, 'a'))
    const photos = () => [...kept.keys()].filter((key) => key.startsWith('photo/')).length

    vi.setSystemTime(Date.now() + 119_000)
    expect((await call('GET', `/api/booth/sessions/${id}`)).status).toBe(200)
    server = start() // a restarted worker still knows about that read
    vi.setSystemTime(Date.now() + 119_000)
    expect((await call('GET', '/api/booth/sessions/current')).body.id).toBe(id)
    expect(photos()).toBe(1)

    vi.setSystemTime(Date.now() + 120_000)
    expect((await call('GET', '/api/booth/sessions/current')).body).toBeNull()
    expect(photos()).toBe(0)
    expect((await call('GET', '/api/admin/history')).body.visits).toMatchObject([{ state: 'abandoned' }])
  })

  it('works again after the storage failed once', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(kept, 'get').mockImplementationOnce(() => {
      throw new Error('storage failed')
    })
    expect((await call('GET', '/api/brand')).status).toBe(500)
    expect((await call('GET', '/api/brand')).status).toBe(200)
  })

  it('takes a guest from the first photo to the finished prints, then forgets the photos', async () => {
    const { id } = (await call('POST', '/api/booth/sessions', { idempotency_key: 'k1' })).body
    const at = `/api/booth/sessions/${id}`
    expect((await call('POST', `${at}/frame`, { frame_id: 'f1' })).body.expected_captures).toBe(2)
    await call('POST', `${at}/captures`, photo(1, 'a'))
    // The same photo sent again after a lost answer is not a second one.
    expect((await call('POST', `${at}/captures`, photo(1, 'a'))).body.session.taken).toBe(1)
    expect((await call('POST', `${at}/finish`)).status).toBe(409)
    await call('POST', `${at}/captures`, photo(2, 'b'))
    expect((await call('POST', `${at}/retake`, { shot_index: 2 })).body.taken).toBe(1)
    await call('POST', `${at}/captures`, photo(2, 'c', 2))
    expect((await call('POST', `${at}/retake`, { shot_index: 2 })).status).toBe(409) // one retake only
    expect((await call('POST', `${at}/finish`)).body.state).toBe('reviewing')

    // The worker may be stopped at any time: a new one carries on with the same visit.
    server = start()
    const sticker = { sticker: 'heart', output: 2, x: 0.5, y: 0.5, size: 0.2, rotation: 0 }
    const made = await call('POST', `${at}/render`, { decoration: { filter: 'bw', stickers: [sticker] } })
    expect(made.body).toMatchObject({ state: 'delivered', outputs: [{ output_index: 1 }, { output_index: 2 }] })
    expect(jobs.map((job) => job.stickers.length)).toEqual([0, 1])
    expect(jobs[1]?.matrix).toEqual([1, 2])
    expect(jobs[1]?.output.slots[0]).toMatchObject({ shot_index: 2, x: 5, width: 30 })

    expect((await call('POST', `${at}/delivery`)).body.expires_at).not.toBeNull() // null means Google Drive
    expect((await call('POST', `${at}/give-up`)).body.state).toBe('completed')
    expect((await call('GET', '/api/booth/sessions/current')).body).toBeNull()
    expect([...kept.keys()].filter((key) => key.startsWith('photo/'))).toEqual([])
    expect((await call('GET', '/api/admin/statistics')).body).toMatchObject({ visits: 1, finished: 1, retakes: 1 })
  })

  it("shows an organizer's saved words and pictures at the booth, and refuses an old revision", async () => {
    const file = { type: 'image/gif', arrayBuffer: async () => new ArrayBuffer(3) }
    const asset = (await call('POST', '/api/admin/assets', new Map<string, unknown>([['kind', 'wait'], ['file', file]]))).body
    const edit = { ...settings, revision: 1, wait_text: 'Hello', wait_front_asset_id: asset.id }
    expect((await call('PUT', '/api/admin/profiles/p1', edit)).body.revision).toBe(2)
    expect((await call('PUT', '/api/admin/profiles/p1', edit)).status).toBe(409)
    const menu = (await call('GET', '/api/booth/frames')).body as FrameMenu
    expect(menu).toMatchObject({ wait_text: 'Hello', wait_front_url: `/api/booth/start/wait_front?v=${asset.id}` })
    expect(menu.wait_middle_url).toBeNull()
  })

  it('keeps one active event, and never deletes it', async () => {
    const copy = (await call('POST', '/api/admin/profiles/p1/duplicate', {})).body as EventProfile
    await call('POST', `/api/admin/profiles/${copy.id}/activate`)
    const all = (await call('GET', '/api/admin/profiles')).body as EventProfile[]
    expect(all.filter((p) => p.is_active).map((p) => p.id)).toEqual([copy.id])
    expect((await call('DELETE', `/api/admin/profiles/${copy.id}`)).status).toBe(409)
    expect((await call('DELETE', '/api/admin/profiles/p1')).status).toBe(200)
  })

  it('says so when something needs the real booth', async () => {
    const answer = await call('POST', '/api/admin/drive/connect', {})
    expect(answer.status).toBe(422)
    expect(answer.body.detail).toContain('โหมดตัวอย่าง')
  })
})

/** Reads GIF LZW back, as a viewer does. */
function unpack(bytes: number[]): number[] {
  const out: number[] = []
  let table: number[][] = []
  let size = 9
  let before: number[] | null = null
  let at = 0
  for (;;) {
    let code = 0
    for (let i = 0; i < size; i++, at++) code |= (((bytes[at >> 3] ?? 0) >> (at & 7)) & 1) << i
    if (code === 256) {
      table = Array.from({ length: 258 }, (_unused, i) => [i])
      size = 9
      before = null
      continue
    }
    if (code === 257) return out
    const entry: number[] = table[code] ?? [...(before ?? []), before?.[0] ?? 0]
    out.push(...entry)
    if (before && table.length < 4096) table.push([...before, entry[0] ?? 0])
    if (table.length === 1 << size && size < 12) size += 1
    before = entry
  }
}

it('packs GIF pixels that read back the same, past a full code table', () => {
  let seed = 7
  const pixels = Uint8Array.from({ length: 40_000 }, () => (seed = (seed * 1103515245 + 12345) % 2147483648) % 216)
  expect(unpack(lzw(pixels))).toEqual([...pixels])
})
