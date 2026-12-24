/** The demo's service worker: answers /api/ from this browser (server.ts), leaves the rest alone. */
import { animate, compose, sizeOf } from './compose'
import { DemoServer, type Catalogue, type Store } from './server'

interface WorkerEvent extends Event {
  waitUntil(work: Promise<unknown>): void
}
interface RequestEvent extends WorkerEvent {
  readonly request: Request
  respondWith(answer: Promise<Response>): void
}
interface Worker {
  readonly registration: { readonly scope: string }
  readonly location: Location
  readonly clients: { claim(): Promise<void> }
  skipWaiting(): Promise<void>
  addEventListener(type: 'install' | 'activate' | 'message', listener: (event: WorkerEvent) => void): void
  addEventListener(type: 'fetch', listener: (event: RequestEvent) => void): void
}
const worker = self as unknown as Worker

const TABLE = 'kept'

function done<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('storage failed'))
  })
}

let opened: Promise<IDBDatabase> | null = null
async function inTable<T>(mode: IDBTransactionMode, work: (table: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  try {
    opened ??= (() => {
      const request = indexedDB.open('photobooth-demo', 1)
      request.onupgradeneeded = () => request.result.createObjectStore(TABLE)
      return done(request)
    })()
    return await done(work((await opened).transaction(TABLE, mode).objectStore(TABLE)))
  } catch (error) {
    opened = null // the browser may have closed it: open it again next time
    throw error
  }
}

const store: Store = {
  get: (key) => inTable<unknown>('readonly', (table) => table.get(key)),
  put: async (key, value) => void (await inTable('readwrite', (table) => table.put(value, key))),
  clear: (prefix) =>
    inTable('readwrite', (table) => table.delete(IDBKeyRange.bound(prefix, `${prefix}\uffff`))),
}

const file = (name: string) => fetch(new URL(`demo/${name}`, worker.registration.scope))

let server: Promise<DemoServer> | null = null
function booth(): Promise<DemoServer> {
  server ??= (async () => {
    const response = await file('data.json')
    if (!response.ok) throw new Error('the demo data is missing')
    return new DemoServer((await response.json()) as Catalogue, store, { compose, animate, sizeOf }, file)
  })()
  server.catch(() => (server = null)) // offline just now: ask again next time
  return server
}

worker.addEventListener('install', (event) => event.waitUntil(worker.skipWaiting()))
worker.addEventListener('activate', (event) => event.waitUntil(worker.clients.claim()))
// A forced reload leaves the page without its worker; start.ts asks for it back.
worker.addEventListener('message', (event) => event.waitUntil(worker.clients.claim()))
worker.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url)
  if (url.origin !== worker.location.origin || !url.pathname.startsWith('/api/')) return
  event.respondWith(
    booth().then(
      (answering) => answering.handle(event.request),
      () => new Response('{"detail":"the demo could not start"}', { status: 503 }),
    ),
  )
})
