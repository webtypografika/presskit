/**
 * THE CABLE, FROM THE MAIN THREAD.
 *
 * A thin, dull wrapper over `skycut-cable-worker.ts`. Everything interesting about the cable is
 * in the worker's header; what matters here is the SHAPE: this hands back an object that writes
 * bytes and can be destroyed, exactly like the socket the network path already uses, so the one
 * send loop in `skycut-engine.ts` serves both. A second send loop for the cable would be a second
 * place for the percentage, the stop, the pacing and the partial-send wording to drift — and
 * those are the parts that cost a run when they are wrong.
 *
 * 🔴 CABLE FAULTS GET CABLE WORDS. Not one refusal here reuses `connectFailed`, `hostInvalid` or
 * `writeTimeout` from the network path. "Could not reach 192.168.1.251" on a machine that is
 * plugged into a cable sends the operator to the router for a fault that is in a socket under the
 * bench.
 */
import { Worker } from 'node:worker_threads'
import { join } from 'node:path'
import type { SkycutEngineRefusal, SkycutTransportRefusalCode } from './skycut-engine'

/* 🔴 ONE LIST OF REFUSALS, NOT TWO. These codes live in the engine's union beside the socket's,
   because the renderer renders ONE list and a code it has never heard of renders as a blank
   failure — the one outcome that teaches an operator nothing. The first draft of this file kept a
   private copy and CAST it across, which type-checks as a lie. It survived for an hour only
   because `tsc --noEmit` without `-p tsconfig.node.json` checks nothing in this repo: the root
   tsconfig is `"files": []` with project references. Check with the project, or do not claim to
   have checked. */
export type SkycutCableRefusalCode = Extract<SkycutTransportRefusalCode, `cable${string}`>

export interface SkycutWire {
  /** What to call this path in a message to a person. */
  readonly label: string
  write(bytes: Uint8Array, timeoutMs: number): Promise<SkycutEngineRefusal | null>
  destroy(): void
}

const refuse = (code: SkycutCableRefusalCode, detail?: string): SkycutEngineRefusal =>
  (detail === undefined ? { code } : { code, detail })

/** 🔴 ASKED, NOT ASSUMED. The answer decides whether PressCal may even offer the cable, and it is
 *  reported through `/health` so PressCal never sends a cable job to a build that cannot run it. */
export function cableSupported(): { ok: boolean; why?: string } {
  if (process.platform !== 'win32') return { ok: false, why: `cable sending is Windows-only; this is ${process.platform}` }
  try { require.resolve('koffi'); return { ok: true } }
  catch { return { ok: false, why: 'the koffi library is not present in this build' } }
}

interface Pending { resolve: (r: unknown) => void; timer: NodeJS.Timeout }

class CableSession {
  private worker: Worker | null = null
  private seq = 0
  private pending = new Map<number, Pending>()
  private dead = false

  private spawn(): Worker {
    if (this.worker) return this.worker
    const w = new Worker(join(__dirname, 'skycut-cable-worker.js'), {
      workerData: { koffiPath: require.resolve('koffi') },
    })
    w.on('message', (m: { id: number }) => {
      const p = this.pending.get(m.id)
      if (!p) return
      clearTimeout(p.timer)
      this.pending.delete(m.id)
      p.resolve(m)
    })
    /* A thread that dies takes every outstanding question with it. Answering them is what keeps a
       send from hanging on a promise nobody will ever settle. */
    const drain = (why: string): void => {
      this.dead = true
      for (const [id, p] of this.pending) {
        clearTimeout(p.timer)
        p.resolve({ id, ok: false, code: 'cableWorkerFault', detail: why })
      }
      this.pending.clear()
      this.worker = null
    }
    w.on('error', (e) => drain(e.message))
    w.on('exit', (code) => { if (!this.dead) drain(`the cable thread ended (${code})`) })
    this.worker = w
    return w
  }

  async ask<T>(msg: Record<string, unknown>, timeoutMs: number, onTimeout: SkycutCableRefusalCode): Promise<T> {
    const w = this.spawn()
    const id = ++this.seq
    return new Promise<T>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        /* 🔴 A STUCK WRITE CANNOT BE UNSTUCK. The thread is inside a Windows call that has not
           returned; there is nothing to cancel. Ending the thread frees the app, and the handle
           goes with the process — said plainly rather than pretended away, because the machine may
           well be holding bytes it has not finished with. */
        try { this.worker?.terminate() } catch { /* already gone */ }
        this.worker = null
        resolve({ id, ok: false, code: onTimeout, detail: `no answer after ${timeoutMs} ms` } as T)
      }, timeoutMs)
      this.pending.set(id, { resolve: resolve as (r: unknown) => void, timer })
      try { w.postMessage(msg) } catch (e) {
        clearTimeout(timer)
        this.pending.delete(id)
        resolve({ id, ok: false, code: 'cableWorkerFault', detail: (e as Error).message } as T)
      }
    })
  }

  stop(): void {
    try { this.worker?.terminate() } catch { /* already gone */ }
    this.worker = null
  }
}

/** Every Skycut on a cable right now, by serial. Read live, every time it is asked. */
export async function cableSerials(timeoutMs = 8000): Promise<{ ok: true; serials: string[] } | { ok: false; refusal: SkycutEngineRefusal }> {
  const support = cableSupported()
  if (!support.ok) return { ok: false, refusal: refuse('cableNotSupported', support.why) }
  const s = new CableSession()
  const r = await s.ask<{ ok: boolean; serials?: string[]; code?: SkycutCableRefusalCode; detail?: string }>(
    { cmd: 'list' }, timeoutMs, 'cableWorkerFault')
  s.stop()
  if (!r.ok) return { ok: false, refusal: refuse(r.code ?? 'cableWorkerFault', r.detail) }
  return { ok: true, serials: r.serials ?? [] }
}

/**
 * Open the named machine's cable and hand back something the send loop can write to.
 *
 * 🔴 THE SERIAL IS REQUIRED AND IS NEVER GUESSED. Two Skycuts on one bench is the ordinary case
 * here, and a send that picks "the one that is plugged in" cuts the wrong material the first day
 * both are.
 */
export async function openCable(args: { serial: string; openTimeoutMs?: number }):
Promise<{ ok: true; wire: SkycutWire; device: string } | { ok: false; refusal: SkycutEngineRefusal }> {
  const support = cableSupported()
  if (!support.ok) return { ok: false, refusal: refuse('cableNotSupported', support.why) }
  const serial = args.serial.trim()
  if (!serial) return { ok: false, refusal: refuse('cableSerialNotFound', 'no serial on the card') }

  const session = new CableSession()
  const opened = await session.ask<{ ok: boolean; device?: string; code?: SkycutCableRefusalCode; detail?: string }>(
    { cmd: 'open', serial }, args.openTimeoutMs ?? 8000, 'cableOpenFailed')
  if (!opened.ok) {
    session.stop()
    return { ok: false, refusal: refuse(opened.code ?? 'cableOpenFailed', opened.detail) }
  }

  const wire: SkycutWire = {
    label: `the cable to ${serial}`,
    async write(bytes, timeoutMs) {
      const r = await session.ask<{ ok: boolean; code?: SkycutCableRefusalCode; detail?: string }>(
        { cmd: 'write', bytes }, timeoutMs, 'cableWriteTimeout')
      return r.ok ? null : refuse(r.code ?? 'cableWriteFailed', r.detail)
    },
    destroy() {
      void session.ask({ cmd: 'close' }, 3000, 'cableWorkerFault').finally(() => session.stop())
    },
  }
  return { ok: true, wire, device: opened.device ?? '' }
}
