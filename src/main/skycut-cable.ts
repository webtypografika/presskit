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
  /**
   * 🔴 TRUE WHILE THIS ROAD CANNOT BE TORN DOWN WITHOUT MAKING THINGS WORSE.
   *
   * A socket is always safe to destroy: the write in flight fails at once and the handle goes.
   * A cable is NOT. A `close` asked while the thread is parked inside `WriteFile` cannot even be
   * READ until that call returns, so the close's own timeout fires and kills a thread that is
   * holding the device — which is how the first version of Stop CREATED the leak it was written
   * to prevent. On this road the caller must leave the wire alone and let the send loop close it
   * at the next chunk boundary, where the thread is idle and a close takes milliseconds.
   */
  tearDownIsUnsafe(): boolean
  /**
   * 🔴 TRUE WHEN THIS ROAD MAY HAVE LEFT THE DEVICE HELD OPEN, so the message an operator reads
   * can say the one thing that fixes it. Only a cable can answer yes: a socket that is destroyed
   * is gone, while a thread parked inside a blocking Windows call owns a handle that nothing in
   * this process can take back. Saying "quit PressKit" is not a confession, it is the remedy —
   * and without it he is left pressing Cut at a machine that answers `Windows error 32` with no
   * cause named, and SignMaster cannot open it either.
   */
  deviceMayBeHeld(): boolean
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

/**
 * One session, ONE thread, for its whole life.
 *
 * 🔴 IT NEVER RESPAWNS, AND THE FIRST DRAFT DID — which produced the worst defect review found in
 * this feature. When a write timed out, the old code terminated the thread and set `worker = null`;
 * the send loop then called `destroy()`, which asked for a `close`, which SPAWNED A FRESH THREAD.
 * That thread's handle was null, so it answered "closed, fine" and was torn down. Meanwhile the
 * original thread — which `terminate()` cannot interrupt, because it is inside a blocking Windows
 * call and not in JavaScript — was still holding the cutter open. The app reported a clean close
 * and the machine stayed locked until PressKit quit. A dead session now STAYS dead and says so.
 */
class CableSession {
  private worker: Worker | null = null
  private started = false
  private seq = 0
  private pending = new Map<number, Pending>()
  private dead = false
  /** Set when a thread was abandoned mid-call. From then on the device may be held by it. */
  private held = false

  deviceMayBeHeld(): boolean { return this.held }

  /** True while a question is outstanding — i.e. the thread is inside a Windows call right now. */
  isBusy(): boolean { return this.pending.size > 0 }

  private spawn(): Worker | null {
    if (this.worker) return this.worker
    /* Dead, or already used and gone. Either way there is no honest thread to hand back. */
    if (this.started) return null
    this.started = true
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
      /* A thread that died WHILE a question was outstanding died inside a Windows call, and that
         call owns the handle. Recording it here too, not only on the timeout path, is what lets
         the operator's message name the remedy after a worker fault as well. */
      if (this.pending.size > 0) this.held = true
      for (const [id, p] of this.pending) {
        clearTimeout(p.timer)
        p.resolve({ id, ok: false, code: 'cableWorkerFault', detail: why })
      }
      this.pending.clear()
      this.worker = null
    }
    w.on('error', (e) => drain(e.message))
    /* 🔴 DRAIN ON EVERY EXIT, DEAD OR NOT. The guard used to be `if (!this.dead)`, which read as
       prudence and acted as the opposite: `dead` is set by the very timeout that KILLS the
       thread, so on exactly the path where a question is still outstanding the drain was
       suppressed and that question could only ever be answered by its own timer — up to a minute
       of total silence after the operator pressed Stop. Draining twice is harmless: the map is
       emptied and every resolve is a no-op the second time. */
    w.on('exit', (code) => drain(`the cable thread ended (${code})`))
    this.worker = w
    return w
  }

  async ask<T>(msg: Record<string, unknown>, timeoutMs: number, onTimeout: SkycutCableRefusalCode): Promise<T> {
    const w = this.spawn()
    if (!w) {
      return { ok: false, code: 'cableWorkerFault', detail: 'this cable session has already ended' } as T
    }
    const id = ++this.seq
    return new Promise<T>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        /* 🔴 A STUCK WRITE CANNOT BE UNSTUCK, AND PRETENDING OTHERWISE IS THE DEFECT. The thread
           is inside a Windows call that has not returned; there is nothing to cancel, and
           `terminate()` only stops JavaScript at the next interrupt check — which a thread in
           native code never reaches. So the thread may run on, and it owns the handle. Ending the
           session here frees the APP, not the device: `held` records that, the wire reports it,
           and the operator is told the one thing that actually releases it. */
        this.held = true
        this.dead = true
        try { this.worker?.terminate() } catch { /* already gone, or beyond reach */ }
        this.worker = null
        resolve({ id, ok: false, code: onTimeout, detail: `no answer after ${timeoutMs} ms` } as T)
      }, timeoutMs)
      this.pending.set(id, { resolve: resolve as (r: unknown) => void, timer })
      /* 🔴 THE ID TRAVELS WITH THE QUESTION. It used not to, and that one missing word meant the
         cable road NEVER WORKED, in any build: `id` was generated, registered in `pending` and
         then left behind, so the worker echoed `req.id` — undefined — every reply missed its
         entry in `pending` and was dropped on the floor, and every single call died of its own
         timeout. The operator read "PressKit could not read the Windows device list" about a
         machine sitting right there on a good cable.
         ⚠️ AND WHY NOTHING CAUGHT IT: every probe written while building this feature posted
         `{ id: 1, cmd: 'list' }` by hand, so the worker always had an id to echo. They tested the
         THREAD and never the thing that talks to it. Drive `cableSerials()` or the `?cableDevices`
         route when checking this road — never the worker directly. */
      try { w.postMessage({ ...msg, id }) } catch (e) {
        clearTimeout(timer)
        this.pending.delete(id)
        resolve({ id, ok: false, code: 'cableWorkerFault', detail: (e as Error).message } as T)
      }
    })
  }

  stop(): void {
    try { this.worker?.terminate() } catch { /* already gone */ }
    this.worker = null
    this.dead = true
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
Promise<{ ok: true; wire: SkycutWire; device: string }
  | { ok: false; refusal: SkycutEngineRefusal; deviceMayBeHeld: boolean }> {
  const support = cableSupported()
  if (!support.ok) return { ok: false, refusal: refuse('cableNotSupported', support.why), deviceMayBeHeld: false }
  const serial = args.serial.trim()
  if (!serial) return { ok: false, refusal: refuse('cableSerialNotFound', 'no serial on the card'), deviceMayBeHeld: false }

  const session = new CableSession()
  const opened = await session.ask<{ ok: boolean; device?: string; code?: SkycutCableRefusalCode; detail?: string }>(
    { cmd: 'open', serial }, args.openTimeoutMs ?? 8000, 'cableOpenFailed')
  if (!opened.ok) {
    /* 🔴 THE OPEN CAN FAIL WITH THE DEVICE ALREADY IN OUR HAND, and the first version of this
       code threw away the only object that knew. `CreateFileW` may well have SUCCEEDED inside
       the worker a moment after the parent's timer gave up — the budget covers enumerating every
       device interface on the machine as well as the open, and both of those block. The session
       is then discarded, no wire is ever built, and `deviceMayBeHeld()` has nothing to be called
       on: the flag was set and unreachable by construction. So the answer carries it out. */
    const mayBeHeld = session.deviceMayBeHeld()
    session.stop()
    return { ok: false, refusal: refuse(opened.code ?? 'cableOpenFailed', opened.detail), deviceMayBeHeld: mayBeHeld }
  }

  const wire: SkycutWire = {
    label: `the cable to ${serial}`,
    async write(bytes, timeoutMs) {
      const r = await session.ask<{ ok: boolean; code?: SkycutCableRefusalCode; detail?: string }>(
        { cmd: 'write', bytes }, timeoutMs, 'cableWriteTimeout')
      return r.ok ? null : refuse(r.code ?? 'cableWriteFailed', r.detail)
    },
    deviceMayBeHeld: () => session.deviceMayBeHeld(),
    tearDownIsUnsafe: () => session.isBusy(),
    destroy() {
      /* 🔴 ONLY A LIVE THREAD CAN CLOSE THE HANDLE IT OPENED. If the session already died —
         a write that never came back, a thread that faulted — there is nobody to ask, and the
         first draft's mistake was to ask anyway, which started a FRESH thread that truthfully
         reported closing the nothing it held. No respawn now: `ask` refuses on a dead session,
         and `deviceMayBeHeld()` is what the operator's message is built from instead. */
      void session.ask({ cmd: 'close' }, 3000, 'cableWorkerFault').finally(() => session.stop())
    },
  }
  return { ok: true, wire, device: opened.device ?? '' }
}
