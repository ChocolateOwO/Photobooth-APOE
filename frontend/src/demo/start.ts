/** Before the demo's first screen: its worker must be answering /api/ (see worker.ts). */
export async function startDemo(): Promise<void> {
  const workers = navigator.serviceWorker
  if (!workers) {
    throw new Error('เบราว์เซอร์นี้เปิดโหมดตัวอย่างไม่ได้ ลองใช้ Chrome, Edge หรือ Safari ในหน้าต่างปกติ (ไม่ใช่โหมดส่วนตัว)')
  }
  const base = import.meta.env.BASE_URL
  const inCharge = new Promise<void>((resolve) => {
    if (workers.controller) resolve()
    else workers.addEventListener('controllerchange', () => resolve(), { once: true })
  })
  await workers.register(`${base}demo-worker.js`, { scope: base })
  const ready = await workers.ready
  if (!workers.controller) ready.active?.postMessage('claim')
  await inCharge

  // Browsers download <a download> past the worker, so those are fetched here first.
  document.addEventListener('click', (event) => {
    const link = (event.target as Element | null)?.closest?.('a[download]')
    const href = link?.getAttribute('href')
    if (!link || !href?.startsWith('/api/')) return
    event.preventDefault()
    void (async () => {
      const response = await fetch(href)
      if (!response.ok) return
      const copy = document.createElement('a')
      copy.href = URL.createObjectURL(await response.blob())
      copy.download = link.getAttribute('download') || (href.split('?')[0] ?? '').split('/').pop() || 'photo'
      copy.click()
      window.setTimeout(() => URL.revokeObjectURL(copy.href), 60_000)
    })()
  })
}
