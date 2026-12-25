/**
 * The booth's server as the GitHub Pages demo has it: inside the visitor's own browser.
 *
 * A service worker (worker.ts) answers every /api/ request with this, so the screens are the real
 * ones, unchanged. Events, pictures and photos stay in this browser and go nowhere. What only the
 * booth PC can do (Google Drive, QR links, frame uploads, other cameras, Face Gate) is refused in words.
 */
import type {
  EventProfile,
  Frame,
  Housekeeping,
  MediaAsset,
  ProfileSettings,
  RetentionPolicy,
  TemplateSpec,
  TemplateSummary,
  ThemeCatalog,
  Visit,
} from '../shared/api/adminClient'
import type {
  BoothFrame,
  BoothSessionState,
  DecorateLayout,
  DecorationCatalog,
  DecorationRequest,
  FrameMenu,
  VersionResponse,
} from '../shared/api/client'
import type { ComposeJob } from './compose'

/** What scripts/export_demo.py writes. */
export interface Catalogue {
  templates: TemplateSummary[]
  specs: Record<string, TemplateSpec>
  themes: ThemeCatalog
  decorations: DecorationCatalog
  frames: Frame[]
  menu: FrameMenu
  profile: EventProfile
  policies: RetentionPolicy[]
  housekeeping: Housekeeping
  version: VersionResponse
}

export interface DemoVisit {
  session: BoothSessionState
  profileId: string
  startKey: string
  record: Visit
  /** When the visitor last did something (ms). */
  touched: number
}

export interface DemoState {
  profiles: EventProfile[]
  assets: MediaAsset[]
  policies: RetentionPolicy[]
  housekeeping: Housekeeping
  brand: { name: string; tagline: string }
  current: DemoVisit | null
  history: Visit[]
}

/** Where the demo keeps things (IndexedDB in the browser, a Map in the tests). */
export interface Store {
  get(key: string): Promise<unknown>
  put(key: string, value: unknown): Promise<void>
  /** Remove every entry whose key starts with this. */
  clear(prefix: string): Promise<void>
}

export interface Tools {
  compose(job: ComposeJob): Promise<Blob>
  animate(photos: Blob[]): Promise<Blob>
  sizeOf(picture: Blob): Promise<{ width: number; height: number }>
}

const STATE = 'state'
const HISTORY_KEPT = 200
const ONLY_AT_THE_BOOTH = 'โหมดตัวอย่างทำรายการนี้ไม่ได้ ใช้ได้เฉพาะเครื่อง Photobooth จริง (not available in the demo)'
const NO_QR =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200"><rect width="200" height="200" fill="#fff"/>' +
  '<g fill="#222" font-family="sans-serif" text-anchor="middle"><text x="100" y="80" font-size="24" font-weight="700">โหมดตัวอย่าง</text>' +
  '<text x="100" y="112" font-size="15">ไม่มี QR และ Google Drive</text><text x="100" y="138" font-size="15">กดปุ่มดาวน์โหลดด้านล่าง</text></g></svg>'

class Refused extends Error {
  readonly status: number
  constructor(status: number, detail: string) {
    super(detail)
    this.status = status
  }
}

function json(body: unknown, status = 200): Response {
  if (status === 204) return new Response(null, { status })
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  })
}

function mix(a: string, b: string, share: number): string {
  const part = (hex: string, i: number) => parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16)
  return `#${[0, 1, 2]
    .map((i) => Math.round(part(a, i) * (1 - share) + part(b, i) * share).toString(16).padStart(2, '0'))
    .join('')}`.toUpperCase()
}

/** Shades around the two chosen colours: simpler than the server's own contrast fitting. */
function mainColours(tokens: Record<string, string>, button: string, text: string) {
  const page = tokens.background ?? '#000000'
  const light = [0, 1, 2].reduce(
    (sum, i) => sum + parseInt(button.slice(1 + i * 2, 3 + i * 2), 16) * ([0.3, 0.59, 0.11][i] ?? 0), 0,
  ) > 150
  const label = light ? '#0F172A' : '#F8FAFC'
  const away = light ? '#FFFFFF' : '#000000'
  return {
    ...tokens,
    heading: text,
    body: text,
    input_text: text,
    muted: mix(text, page, 0.36),
    placeholder: mix(text, page, 0.36),
    link: button,
    focus_ring: button,
    input_focus_border: button,
    primary_bg: button,
    primary_text: label,
    primary_hover: mix(button, away, 0.12),
    primary_pressed: mix(button, away, 0.24),
    primary_disabled_bg: mix(button, page, 0.55),
    primary_disabled_text: mix(label, page, 0.35),
  }
}

export class DemoServer {
  private state: Promise<DemoState> | null = null
  private queue: Promise<unknown> = Promise.resolve()
  private readonly data: Catalogue
  private readonly store: Store
  private readonly tools: Tools
  /** A file of the exported data ("frames/<id>.png"). */
  private readonly file: (name: string) => Promise<Response>

  constructor(data: Catalogue, store: Store, tools: Tools, file: (name: string) => Promise<Response>) {
    this.data = data
    this.store = store
    this.tools = tools
    this.file = file
  }

  /** Answer one request. Changes run one after another, as on the server. */
  handle(request: Request): Promise<Response> {
    const run = async () => {
      try {
        this.state ??= this.load().catch((error: unknown) => {
          this.state = null // ask the storage again next time
          throw error
        })
        const state = await this.state
        const url = new URL(request.url)
        // A visit whose tab was simply closed ends here, so the next person never sees its photos.
        const visit = state.current
        if (visit && Date.now() - visit.touched >= visit.session.inactivity_timeout_s * 1000) {
          await this.end(state, 'abandoned')
        }
        const booth = url.pathname.startsWith('/api/booth/sessions')
        if (booth && state.current) state.current.touched = Date.now()
        const response = await this.route(request, url, state)
        // Kept on a visit's reads too: a restarted worker must know somebody was still there.
        if (booth || request.method !== 'GET') await this.store.put(STATE, state)
        return response
      } catch (error) {
        if (error instanceof Refused) return json({ detail: error.message }, error.status)
        console.error('demo server', error)
        return json({ detail: 'the demo could not do that' }, 500)
      }
    }
    if (request.method === 'GET') return run()
    const answer = this.queue.then(run)
    this.queue = answer
    return answer
  }

  private async load(): Promise<DemoState> {
    const kept = (await this.store.get(STATE)) as DemoState | undefined
    return (
      kept ?? {
        profiles: [structuredClone(this.data.profile)],
        assets: [],
        policies: this.data.policies,
        housekeeping: this.data.housekeeping,
        brand: { name: 'APOE', tagline: 'PHOTOBOOTH' },
        current: null,
        history: [],
      }
    )
  }

  private async route(request: Request, url: URL, state: DemoState): Promise<Response> {
    const path = url.pathname
    const verb = `${request.method} ${path}`
    const body = async () => (await request.json()) as Record<string, unknown>

    if (path.startsWith('/api/admin/')) return this.admin(request, url, state, body)
    if (path.startsWith('/api/booth/sessions')) return this.visit(request, path, state)

    if (verb === 'GET /api/health') return json({ status: 'ok', database: 'ok', instance: 'sandbox' })
    if (verb === 'GET /api/version') return json(this.data.version)
    if (verb === 'GET /api/brand') return json(state.brand)
    if (verb === 'GET /api/kiosk/status') return json({ paired: true })
    if (verb === 'POST /api/booth/ping') return json({ ok: true })
    if (verb === 'GET /api/booth/camera/source') return json({ hub: false, capture_width: 1920 })
    if (verb === 'GET /api/booth/face-gate/status') return json({ enabled: false })
    if (verb === 'POST /api/booth/faces') return json({ faces: [] })
    if (verb === 'GET /api/booth/decorations') return json(this.data.decorations)
    if (verb === 'GET /api/booth/frames') return json(this.menu(this.active(state), state))
    if (verb === 'GET /api/templates') return json(this.data.templates)

    let found = /^\/api\/booth\/frames\/([^/]+)\/preview\.jpg$/.exec(path)
    if (found) return this.file(`previews/${found[1]}-1.jpg`)
    found = /^\/api\/booth\/decorations\/stickers\/([a-z0-9_]+)\.png$/.exec(path)
    if (found) return this.file(`stickers/${found[1]}.png`)
    // The picture's own id is its version, so a tested event shows its own pictures too.
    if (path.startsWith('/api/booth/start/')) return this.picture(`asset/${url.searchParams.get('v')}`)
    found = /^\/api\/templates\/([a-z0-9_]+)(?:\/(guide|blank)\.png)?$/.exec(path)
    if (found?.[2]) return this.file(`templates/${found[1]}-${found[2]}.png`)
    if (found) return json(this.known(this.data.specs[found[1] ?? ''], 'template not found'))
    throw new Refused(request.method === 'GET' ? 404 : 422, ONLY_AT_THE_BOOTH)
  }

  // ---- events and pictures ---------------------------------------------------------------
  private known<T>(value: T | undefined | null, detail: string): T {
    if (value === undefined || value === null) throw new Refused(404, detail)
    return value
  }

  private active(state: DemoState): EventProfile {
    return this.known(state.profiles.find((p) => p.is_active), 'no event is active on this booth yet')
  }

  private async picture(key: string): Promise<Response> {
    const blob = this.known((await this.store.get(key)) as Blob | undefined, 'picture not found')
    return new Response(blob, { headers: { 'Content-Type': blob.type, 'Cache-Control': 'no-store' } })
  }

  /** What an event offers its guests (backend booth/service.py, FrameMenuResponse). */
  private menu(profile: EventProfile, state: DemoState): FrameMenu {
    const s = { ...this.data.profile.settings, ...profile.settings }
    const picture = (kind: string, id: string | null | undefined) =>
      id && state.assets.some((asset) => asset.id === id) ? `/api/booth/start/${kind}?v=${id}` : null
    const frames = this.data.menu.frames.filter(
      (f) => s.enabled_layouts.includes(f.plan.template_key) && !(s.hidden_frames ?? []).includes(f.id),
    )
    const mark = s.footer_mode === 'image' ? picture('footer', s.footer_logo_asset_id) : null
    return {
      ...this.data.menu,
      frames,
      layouts: [...new Set(frames.map((f) => f.plan.template_key))],
      allow_surprise_me: Boolean(s.allow_surprise_me) && frames.length > 1,
      theme: s.theme.tokens,
      start_screen: {
        start_button_text: s.start_button_text ?? 'Start',
        logo_url: picture('logo', s.logo_asset_id),
        background_url: picture('background', s.background_asset_id),
      },
      countdown_seconds: s.countdown_seconds ?? 5,
      zoom_step: s.zoom_step ?? true,
      footer: {
        mode: s.footer_mode === 'image' && !mark ? 'text' : (s.footer_mode ?? 'text'),
        text: s.footer_text ?? '',
        image_url: mark,
        height_pct: s.footer_height_pct ?? 10,
      },
      wait_text: s.wait_text ?? '',
      wait_style: s.wait_style ?? 'santa',
      wait_background_url: picture('wait', s.wait_background_asset_id),
      wait_middle_url: picture('wait_middle', s.wait_middle_asset_id),
      wait_front_url: picture('wait_front', s.wait_front_asset_id),
      wait_look: { ...this.data.menu.wait_look, ...s.wait_look },
    }
  }

  // ---- a visit -----------------------------------------------------------------------------
  private async start(state: DemoState, profile: EventProfile, key: string, isTest: boolean) {
    if (state.current?.startKey === key) return state.current.session
    await this.end(state, 'abandoned')
    const s = { ...this.data.profile.settings, ...profile.settings }
    const id = crypto.randomUUID()
    const session: BoothSessionState = {
      id,
      is_test: isTest,
      state: 'eligibility_ok',
      state_version: 1,
      countdown_seconds: s.countdown_seconds ?? 5,
      mirror: s.mirror ?? true,
      retake_mode: s.retake_mode ?? 'per_photo',
      retakes_per_photo: s.retakes_per_photo ?? 2,
      retake_limit: s.retake_limit ?? 'per_photo',
      shot_advance: s.shot_advance ?? 'first',
      decorate_seconds: s.decorate_seconds ?? 300,
      inactivity_timeout_s: s.inactivity_timeout_s ?? 120,
      expected_captures: 0,
      taken: 0,
      template_key: null,
      layout_label: null,
      frame_id: null,
      shots: [],
      outputs: [],
    }
    const record: Visit = {
      id,
      profile_id: profile.id,
      profile_name: profile.settings.name,
      started_at: new Date().toISOString(),
      ended_at: null,
      end_reason: null,
      state: session.state,
      layout: null,
      photos: 0,
      retakes: 0,
      failed_attempts: 0,
      outputs: 0,
      filter: null,
      stickers: 0,
      link_issued: false,
      link_opened: false,
      downloads: 0,
    }
    state.current = { session, profileId: profile.id, startKey: key, record, touched: Date.now() }
    return session
  }

  /** The visit is over: its photos go at once, only its line in the history stays. */
  private async end(state: DemoState, how: string): Promise<void> {
    const visit = state.current
    if (!visit) return
    const { session, record } = visit
    session.state = session.state === 'delivered' ? 'completed' : how
    session.state_version += 1
    if (!session.is_test) {
      state.history = [
        { ...record, state: session.state, ended_at: new Date().toISOString(), end_reason: session.state },
        ...state.history,
      ].slice(0, HISTORY_KEPT)
    }
    state.current = null
    await this.store.clear('photo/')
  }

  private layout(session: BoothSessionState): DecorateLayout {
    const spec = this.known(this.data.specs[session.template_key ?? ''], 'no frame chosen yet')
    return {
      mirror: session.mirror,
      frame_url: `/api/booth/sessions/${session.id}/frame.png`,
      outputs: spec.output_capture_groups.map((group, index) => ({
        output_index: index + 1,
        width: spec.width_px,
        height: spec.height_px,
        slots: spec.slots.map((slot, i) => {
          const shot = session.shots.find((s) => s.shot_index === group[i])
          return {
            capture_id: shot?.capture_id ?? '',
            shot_index: group[i] ?? 0,
            version: shot?.version ?? null,
            x: slot.x,
            y: slot.y,
            width: slot.w,
            height: slot.h,
          }
        }),
      })),
    }
  }

  private async visit(request: Request, path: string, state: DemoState): Promise<Response> {
    const verb = `${request.method} ${path.slice('/api/booth/sessions'.length)}`
    if (verb === 'POST ') {
      const { idempotency_key } = (await request.json()) as { idempotency_key: string }
      return json(await this.start(state, this.active(state), idempotency_key, false), 201)
    }
    if (verb === 'GET /current') return json(state.current?.session ?? null)
    const [, method, id, rest = ''] = /^(\w+) \/([^/]+)\/?(.*)$/.exec(verb) ?? []
    const held = state.current
    if (!held || held.session.id !== id) throw new Refused(404, 'this booth session no longer exists')
    const { session, record } = held
    const act = `${method} ${rest}`
    const need = (wanted: string) => {
      if (session.state !== wanted) throw new Refused(409, `this session is ${session.state}`)
    }
    const move = (to = session.state) => {
      session.state = to
      session.state_version += 1
      session.taken = session.shots.filter((shot) => shot.done).length
      return json(session)
    }

    if (act === 'GET ') return json(session)
    if (act === 'POST frame') {
      need('eligibility_ok')
      const { frame_id } = (await request.json()) as { frame_id: string }
      const profile = this.known(state.profiles.find((p) => p.id === held.profileId), 'no such event')
      const frame: BoothFrame = this.known(
        this.menu(profile, state).frames.find((f) => f.id === frame_id), 'this frame is not offered',
      )
      session.frame_id = frame.id
      session.template_key = frame.plan.template_key
      session.layout_label = frame.plan.layout_label
      session.expected_captures = frame.plan.captures
      session.shots = Array.from({ length: frame.plan.captures }, (_unused, i) => ({
        shot_index: i + 1, attempt_no: 1, done: false, capture_id: null, version: null,
      }))
      record.layout = frame.plan.layout_label
      return move('capturing')
    }
    if (act === 'POST captures') {
      need('capturing')
      const form = await request.formData()
      const shot = this.known(
        session.shots.find((s) => s.shot_index === Number(form.get('shot_index'))), 'no such photo',
      )
      const key = String(form.get('idempotency_key'))
      if (shot.version !== key) {
        if (shot.done || shot.attempt_no !== Number(form.get('attempt_no'))) {
          throw new Refused(409, 'that photo was already taken')
        }
        shot.capture_id = crypto.randomUUID()
        // The type is set here: a form file can lose it on the way through the worker.
        const photo = new Blob([await (form.get('file') as File).arrayBuffer()], { type: 'image/jpeg' })
        await this.store.put(`photo/${shot.capture_id}`, photo)
        shot.version = key
        shot.done = true
        record.photos += 1
        move()
      }
      return json({
        capture_id: shot.capture_id, shot_index: shot.shot_index, attempt_no: shot.attempt_no, status: 'ok', session,
      })
    }
    if (act === 'POST retake') {
      need('capturing')
      const asked = (await request.json()) as { shot_index?: number; state_version?: number }
      if (asked.state_version !== undefined && asked.state_version !== session.state_version) {
        throw new Refused(409, 'the visit moved on')
      }
      const spent = session.shots.reduce((sum, shot) => sum + shot.attempt_no - 1, 0)
      const wanted = session.shots.filter((s) => asked.shot_index === undefined || s.shot_index === asked.shot_index)
      const total = session.retake_limit === 'total' && session.retake_mode !== 'all'
      if (
        session.retake_mode === 'none' ||
        wanted.some((s) => !s.done || (total ? spent : s.attempt_no - 1) >= session.retakes_per_photo)
      ) {
        throw new Refused(409, 'no retakes left')
      }
      for (const shot of wanted) {
        shot.attempt_no += 1
        shot.done = false
        shot.capture_id = null
        shot.version = null
        record.retakes += 1
      }
      return move()
    }
    if (act === 'POST finish') {
      need('capturing')
      if (session.shots.some((shot) => !shot.done)) throw new Refused(409, 'some photos are still missing')
      return move('reviewing')
    }
    if (act === 'GET decorate') return json(this.layout(session))
    if (act === 'GET frame.png') return this.file(`frames/${session.frame_id}.png`)
    if (act === 'POST render') {
      if (session.state === 'delivered') return json(session) // a retry of the same request
      need('reviewing')
      const { decoration } = (await request.json()) as { decoration?: DecorationRequest }
      await this.render(held, decoration)
      return move('delivered')
    }
    if (act === 'POST delivery') {
      need('delivered')
      record.link_issued = true
      return json({
        url: 'โหมดตัวอย่าง: รูปอยู่ในเบราว์เซอร์นี้เท่านั้น กดดาวน์โหลดก่อนกด Done',
        qr_svg: NO_QR,
        // Never null: the page reads that as "the photos are in Google Drive".
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
      })
    }
    if (act === 'GET delivery/progress') return json({ share: null })
    if (act === 'POST give-up') {
      await this.end(state, 'cancelled')
      return json(session)
    }
    if (act === 'GET animation.gif') {
      const photos = await Promise.all(session.shots.map((s) => this.store.get(`photo/${s.capture_id}`)))
      return new Response(await this.tools.animate(photos.filter((p): p is Blob => p instanceof Blob)))
    }
    const image = /^GET (captures|outputs)\/([^/]+)\.jpg$/.exec(act)
    if (image) return this.picture(`photo/${image[2]}`)
    throw new Refused(404, 'not found')
  }

  private async render(held: DemoVisit, decoration: DecorationRequest | undefined): Promise<void> {
    const { session, record } = held
    const blob = async (name: string) => {
      const response = await this.file(name)
      if (!response.ok) throw new Error(`${name} is missing`)
      return response.blob()
    }
    const frame = await blob(`frames/${session.frame_id}.png`)
    const photos = new Map<string, Blob>()
    for (const shot of session.shots) {
      const id = shot.capture_id ?? ''
      photos.set(id, this.known((await this.store.get(`photo/${id}`)) as Blob | undefined, 'photo not found'))
    }
    const filter = this.data.decorations.filters.find((f) => f.key === decoration?.filter)
    const placed = decoration?.stickers ?? []
    session.outputs = []
    for (const output of this.layout(session).outputs) {
      const stickers = []
      for (const sticker of placed.filter((s) => s.output === output.output_index)) {
        const offer = this.known(
          this.data.decorations.stickers.find((s) => s.key === sticker.sticker), 'unknown sticker',
        )
        stickers.push({ placed: sticker, art: await blob(`stickers/${offer.key}.png`) })
      }
      const made = await this.tools.compose({
        output,
        mirror: session.mirror,
        matrix: filter && filter.key !== 'none' ? filter.matrix : null,
        frame,
        photos,
        stickers,
      })
      const id = crypto.randomUUID()
      await this.store.put(`photo/${id}`, made)
      session.outputs.push({
        id, output_index: output.output_index, width: output.width, height: output.height, version: id,
      })
    }
    record.outputs = session.outputs.length
    record.filter = filter?.key ?? 'none'
    record.stickers = placed.length
  }

  // ---- the organizer -----------------------------------------------------------------------
  private async admin(
    request: Request,
    url: URL,
    state: DemoState,
    body: () => Promise<Record<string, unknown>>,
  ): Promise<Response> {
    const path = url.pathname.slice('/api/admin'.length)
    const verb = `${request.method} ${path}`
    const now = new Date().toISOString()

    // Nothing here is worth a password: whoever opens the demo is its organizer.
    if (verb === 'GET /auth/session' || verb === 'POST /auth/login') {
      return json({ username: 'demo', csrf_token: 'demo', expires_in_seconds: 86400 })
    }
    if (verb === 'POST /auth/logout') return json(null, 204)
    if (verb === 'GET /themes') return json(this.data.themes)
    if (verb === 'POST /themes/main-colours') {
      const asked = (await body()) as { tokens: Record<string, string>; button: string; text: string }
      return json({
        tokens: mainColours(asked.tokens, asked.button, asked.text), button: asked.button, text: asked.text,
      })
    }
    if (verb === 'PUT /brand') {
      const { name, tagline } = (await body()) as { name: string; tagline?: string }
      state.brand = { name, tagline: tagline ?? '' }
      return json(state.brand)
    }
    if (path === '/profiles' || path.startsWith('/profiles/')) return this.profiles(verb, url, state, body, now)

    // ---- frames and pictures
    const usedBy = (frame: Frame) =>
      state.profiles
        .filter((p) => p.settings.enabled_layouts.includes(frame.template_key))
        .map((p) => (p.deleted_at === null ? p.settings.name : `${p.settings.name} (deleted)`))
    if (verb === 'GET /frames') {
      const key = url.searchParams.get('template_key')
      return json(
        this.data.frames
          .filter((f) => !key || f.template_key === key)
          .map((f) => ({ ...f, used_by: usedBy(f) })),
      )
    }
    const frame = /^GET \/frames\/([^/]+)(?:\/(content|preview\/(\d+)\.jpg))?$/.exec(verb)
    if (frame?.[3]) return this.file(`previews/${frame[1]}-${frame[3]}.jpg`)
    if (frame?.[2]) return this.file(`frames/${frame[1]}.png`)
    if (frame) return json(this.known(this.data.frames.find((f) => f.id === frame[1]), 'frame not found'))
    if (verb === 'POST /assets') {
      const form = await request.formData()
      const file = form.get('file') as File
      const id = crypto.randomUUID()
      const picture = new Blob([await file.arrayBuffer()], { type: file.type })
      let size: { width: number; height: number }
      try {
        size = await this.tools.sizeOf(picture)
      } catch {
        throw new Refused(422, 'The file is not a readable picture.')
      }
      const asset: MediaAsset = {
        id, kind: form.get('kind') as MediaAsset['kind'], mime: file.type, ...size,
        bytes: picture.size, sha256: id.replaceAll('-', '').padEnd(64, '0'), created_at: now,
      }
      await this.store.put(`asset/${id}`, picture)
      state.assets.push(asset)
      return json(asset, 201)
    }
    const asset = /^GET \/assets\/([^/]+)(\/content)?$/.exec(verb)
    if (asset?.[2]) return this.picture(`asset/${asset[1]}`)
    if (asset) return json(this.known(state.assets.find((a) => a.id === asset[1]), 'asset not found'))

    // ---- trying a saved event
    const menu = /^GET \/booth-test\/menu\/(.+)$/.exec(verb)
    if (menu) {
      return json(this.menu(this.known(state.profiles.find((p) => p.id === menu[1]), 'no such event'), state))
    }
    if (verb === 'POST /booth-test/sessions') {
      const asked = (await body()) as { profile_id: string; idempotency_key: string }
      const profile = this.known(state.profiles.find((p) => p.id === asked.profile_id), 'no such event')
      return json(await this.start(state, profile, asked.idempotency_key, true), 201)
    }
    if (verb === 'POST /booth-test/cleanup') {
      if (state.current?.session.is_test) await this.end(state, 'cancelled')
      return json(null, 204)
    }

    // ---- what happened
    if (verb === 'GET /activity') return json({ records: [], more: false })
    if (path === '/history' || path === '/statistics') return json(this.past(path, url, state))
    const seen = /^GET \/history\/(.+)$/.exec(verb)
    if (seen) {
      return json({ visit: this.known(state.history.find((v) => v.id === seen[1]), 'no such visit'), timeline: [] })
    }

    // ---- how long things are kept (shown and saved, but the demo removes photos by itself)
    if (verb === 'GET /retention/policies') return json(state.policies)
    if (verb === 'GET /retention/runs') return json([])
    if (verb === 'GET /retention/housekeeping') return json(state.housekeeping)
    if (verb === 'PUT /retention/housekeeping') {
      state.housekeeping = {
        ...state.housekeeping, ...(await body()), revision: state.housekeeping.revision + 1, updated_at: now,
      }
      return json(state.housekeeping)
    }

    // ---- the machine
    if (verb === 'GET /drive') {
      return json({
        state: 'off', connected: false, client_saved: false, login_url: null, folder_url: null, error: null,
        event_folders: {},
      })
    }
    if (verb === 'GET /screen') return json({ camera_index: null, capture_width: 1920, tv_url: null })
    if (verb === 'GET /screen/cameras') return json([])
    if (verb === 'GET /face-gate/config') {
      return json({
        enabled: false, mode: 'auto', hub_url: '', direct_url: '', enroll_url: '', guest_enroll_url: '',
        enroll_qr_svg: '', has_staff_bypass_code: false, seconds_window: 10,
      })
    }
    if (verb === 'GET /face-gate/stats') {
      return json({
        total_checks: 0, matched: 0, denied: 0, bypass: 0, offline: 0, unique_registered_aliases: 0,
        total_unregistered_faces: 0,
      })
    }
    if (verb === 'GET /system') {
      const room = await navigator.storage?.estimate?.().catch(() => undefined)
      const total = room?.quota ?? 0
      return json({
        ...this.data.version, profile: 'demo', database: 'ok', kiosk_url: url.origin, delivery_url: '-',
        active_event: state.profiles.find((p) => p.is_active)?.settings.name ?? null,
        disk_total_bytes: total, disk_free_bytes: total - (room?.usage ?? 0), storage_bytes: room?.usage ?? 0,
        last_cleanup_at: null, last_cleanup_errors: [], started_at: now, visits_in_progress: state.current ? 1 : 0,
      })
    }
    throw new Refused(request.method === 'GET' ? 404 : 422, ONLY_AT_THE_BOOTH)
  }

  private async profiles(
    verb: string,
    url: URL,
    state: DemoState,
    body: () => Promise<Record<string, unknown>>,
    now: string,
  ): Promise<Response> {
    const free = (name: string, except?: string) => {
      const same = (p: EventProfile) => p.settings.name.toLowerCase() === name.trim().toLowerCase()
      if (state.profiles.some((p) => p.id !== except && p.deleted_at === null && same(p))) {
        throw new Refused(409, 'another live profile already uses this name')
      }
    }
    const add = (settings: ProfileSettings) => {
      const made: EventProfile = {
        id: crypto.randomUUID(), settings, is_active: false, revision: 1, created_at: now, updated_at: now,
        deleted_at: null,
      }
      state.profiles.push(made)
      return json(made, 201)
    }
    if (verb === 'GET /profiles') {
      const all = url.searchParams.get('include_deleted') === 'true'
      return json(state.profiles.filter((p) => all || p.deleted_at === null))
    }
    const complete = (sent: Record<string, unknown>) => {
      const given = Object.fromEntries(Object.entries(sent).filter(([key]) => key !== 'revision'))
      const settings = { ...this.data.profile.settings, ...given } as ProfileSettings
      settings.theme ??= this.data.profile.settings.theme
      settings.enabled_layouts ??= this.data.profile.settings.enabled_layouts
      return settings
    }
    if (verb === 'POST /profiles') {
      const settings = complete(await body())
      free(settings.name)
      return add(settings)
    }
    const [, method, id, action] = /^(\w+) \/profiles\/([^/]+)(?:\/(\w+))?$/.exec(verb) ?? []
    const profile = this.known(state.profiles.find((p) => p.id === id), 'event profile not found')
    const changed = () => {
      profile.revision += 1
      profile.updated_at = now
      return json(profile)
    }
    const usable = (settings: ProfileSettings) => {
      if (this.menu({ ...profile, settings }, state).frames.length === 0) {
        throw new Refused(422, 'Choose at least one photo size with a frame before this event can be active.')
      }
    }
    if (method === 'GET' && !action) return json(profile)
    if (method === 'PUT' && !action) {
      const sent = await body()
      if (sent.revision !== profile.revision) {
        throw new Refused(409, 'the profile was changed elsewhere; reload and try again')
      }
      const settings = complete(sent)
      free(settings.name, profile.id)
      if (profile.is_active) usable(settings)
      profile.settings = settings
      return changed()
    }
    if (method === 'DELETE' && !action) {
      if (profile.is_active) {
        throw new Refused(409, 'the active profile can not be deleted; activate another profile first')
      }
      profile.deleted_at = now
      return changed()
    }
    if (action === 'activate') {
      usable(profile.settings)
      for (const other of state.profiles) other.is_active = other === profile
      return changed()
    }
    if (action === 'restore') {
      free(profile.settings.name, profile.id)
      profile.deleted_at = null
      return changed()
    }
    if (action === 'duplicate') {
      const text = await body().catch(() => ({}) as Record<string, unknown>)
      const base = `${profile.settings.name} (copy)`
      let name = typeof text.name === 'string' && text.name ? text.name : base
      for (let n = 2; state.profiles.some((p) => p.deleted_at === null && p.settings.name === name); n++) {
        name = `${base} ${n}`
      }
      return add({ ...structuredClone(profile.settings), name })
    }
    throw new Refused(405, 'Method Not Allowed')
  }

  /** The history list, or the numbers on the statistics page. */
  private past(path: string, url: URL, state: DemoState): unknown {
    const ask = url.searchParams
    const since = ask.get('since')
    const until = ask.get('until')
    const states = [...ask.getAll('state'), ...ask.getAll('states')]
    const visits = state.history.filter(
      (v) =>
        (!since || Date.parse(v.started_at) >= Date.parse(since)) &&
        (!until || Date.parse(v.started_at) < Date.parse(until)) &&
        (!ask.get('profile_id') || v.profile_id === ask.get('profile_id')) &&
        (states.length === 0 || states.includes(v.state)),
    )
    if (path === '/history') {
      const offset = Number(ask.get('offset') ?? 0)
      return { offset, total: visits.length, visits: visits.slice(offset, offset + Number(ask.get('limit') ?? 50)) }
    }
    const sum = (of: (v: Visit) => number) => visits.reduce((total, v) => total + of(v), 0)
    const by = (of: (v: Visit) => string | null) => {
      const counts = new Map<string, number>()
      for (const v of visits) {
        const key = of(v)
        if (key !== null) counts.set(key, (counts.get(key) ?? 0) + 1)
      }
      return [...counts].map(([key, count]) => ({ key, count }))
    }
    const finished = visits.filter((v) => v.state === 'completed')
    const minutes = finished.map((v) => (Date.parse(v.ended_at ?? v.started_at) - Date.parse(v.started_at)) / 60000)
    return {
      since, until, visits: visits.length, finished: finished.length, in_progress: state.current ? 1 : 0,
      abandoned: sum((v) => Number(v.state === 'abandoned')), cancelled: sum((v) => Number(v.state === 'cancelled')),
      errors: 0, failed_attempts: 0, photos: sum((v) => v.photos), retakes: sum((v) => v.retakes),
      outputs: sum((v) => v.outputs), links_opened: 0, downloads: 0,
      decorated: sum((v) => Number(v.stickers > 0 || (v.filter !== null && v.filter !== 'none'))),
      average_minutes: minutes.length ? minutes.reduce((a, b) => a + b, 0) / minutes.length : null,
      by_layout: by((v) => v.layout), by_filter: by((v) => v.filter),
      by_hour: by((v) => String(new Date(v.started_at).getHours())),
    }
  }
}
