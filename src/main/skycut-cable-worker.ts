/**
 * THE CABLE, ON ITS OWN THREAD.
 *
 * 🔴 WHY A THREAD AT ALL. Writing to this device BLOCKS. The machine's buffer is small and the
 * whole reason the stream is paced is that it fills; when it is full, `WriteFile` does not return
 * until the machine has chewed through enough to take more. On the main thread that is a frozen
 * window for as long as the job takes — and, far worse, a dead Stop button, which is the one
 * control that matters while a blade is moving.
 *
 * 🔴 WHY NOT `fs`. Windows reports this device as FILE_TYPE_UNKNOWN. The C runtime refuses to wrap
 * such a handle, so libuv reports UV_UNKNOWN (-4094), so `fs.open` fails — with every flag
 * combination, every form of the path, and every version of Node and Electron. Proved on
 * 31/12/2026 against a D24 on the cable: eleven flag combinations opened it through the Windows
 * call directly, and all four through `fs` failed. This is not a setting that can be found. The
 * only way in is to call Windows ourselves, which is what this file does.
 *
 * 🔴 ZERO BYTES UNLESS ASKED. `WriteFile` is reached from exactly one message, `write`, and that
 * message carries the bytes the protocol composed. Nothing in this file composes a command, adds
 * a byte, or retries a write on its own. A retry would be a second stream landing on top of the
 * first — garbage coordinates on a machine holding a blade.
 *
 * 🔴 NEVER PICKS A MACHINE. George has two Skycuts. The caller names a serial; if that serial is
 * not on a cable, this refuses by name. If it names none and two are plugged in, this refuses
 * too. Choosing for him is how the wrong machine cuts.
 */
import { parentPort, workerData } from 'node:worker_threads'
import { execFileSync } from 'node:child_process'

/* The printer-class device interface. Skycut binds to Microsoft's own `usbprint.sys` — it is a
   printer as far as Windows is concerned, which is why no driver has to be installed and why
   this is the GUID to look under. */
const PRINTER_INTERFACE_GUID = '{28d78fad-5a12-11d1-ae5b-0000f803a8c2}'
/* The family's USB vendor id. Not a model: every Skycut in the D series answers to it. */
const SKYCUT_VID = 'VID_0483'

const GENERIC_WRITE = 0x40000000
const FILE_SHARE_READ_WRITE = 0x00000003
const OPEN_EXISTING = 3

export type CableWorkerRequest =
  | { id: number; cmd: 'list' }
  | { id: number; cmd: 'open'; serial: string }
  | { id: number; cmd: 'write'; bytes: Uint8Array }
  | { id: number; cmd: 'close' }

export type CableWorkerReply =
  | { id: number; ok: true; serials?: string[]; device?: string; written?: number }
  | { id: number; ok: false; code: string; detail?: string }

/* eslint-disable @typescript-eslint/no-explicit-any */
const koffi: any = require(workerData.koffiPath)
const k32 = koffi.load('kernel32.dll')
const CreateFileW = k32.func('__stdcall', 'CreateFileW', 'void*',
  ['str16', 'uint32', 'uint32', 'void*', 'uint32', 'uint32', 'void*'])
const CloseHandle = k32.func('__stdcall', 'CloseHandle', 'bool', ['void*'])
const GetLastError = k32.func('__stdcall', 'GetLastError', 'uint32', [])
/* The one call that moves bytes. Declared once, used from one place. */
const WriteFile = k32.func('__stdcall', 'WriteFile', 'bool',
  ['void*', 'void*', 'uint32', koffi.out(koffi.pointer('uint32')), 'void*'])

/**
 * Every Skycut currently on a cable, by serial, read from a LIVE enumeration.
 *
 * 🔴 THE PATH IS NEVER STORED. It carries the serial and the interface GUID, and it changes when
 * the machine moves to another port or is replugged. A path written down on a card is a path that
 * will one day open nothing — or, with the wrong serial in it, the other machine.
 */
/* 🔴 EVERY REFUSAL CARRIES A DETAIL, AND THIS ONE WAS ADDED WITHOUT ONE — by the same commit
   whose comment says every reply has one. The engine's message interpolates `detail ?? code`,
   so without this the operator read the bare word "cableListUnreadable": a developer's
   identifier, on the one failure that is nobody's fault and needs explaining most. */
const LOCALE_DETAIL = 'Windows listed its devices in words this build cannot read'

function devicesOnCable(): { devices: { serial: string; path: string }[]; readable: boolean } {
  const out = execFileSync('pnputil', ['/enum-interfaces'], { encoding: 'utf8', windowsHide: true })
  const found: { serial: string; path: string }[] = []
  let path: string | null = null
  /* 🔴 WHETHER WE COULD READ THIS AT ALL, which is a different question from what we found.
     `pnputil`'s field labels are LOCALISED: on a Greek, German or Polish Windows neither pattern
     below matches a single line, and the first draft answered that with an empty list — "no
     cutter is plugged in", about a machine sitting right there on a good cable. The device PATHS
     are not localised (they are device ids), so they are matched on their own shape; if paths
     appear and no status label ever does, we know the output is in a language this build cannot
     read, and we say THAT instead of inventing an absence. */
  const PATH_SHAPE = /\\\\\?\\[A-Za-z]+#[^\s]*#\{[0-9a-fA-F-]{36}\}/
  let sawPath = false
  let sawStatus = false
  for (const raw of out.split(/\r?\n/)) {
    const line = raw.trim()
    const shaped = line.match(PATH_SHAPE)
    if (shaped) { path = shaped[0]; sawPath = true; continue }
    /* Only an ENABLED interface is a machine that is actually there. A Skycut that was unplugged
       still has a disabled interface listed, with the same shape, and opening it fails late
       instead of refusing early. */
    const status = line.match(/^[^:]*:\s*(Enabled|Disabled)\s*$/i)
    if (status) {
      sawStatus = true
      const enabled = status[1].toLowerCase() === 'enabled'
      const p = path
      path = null
      if (!enabled || !p) continue
      if (!p.includes(SKYCUT_VID)) continue
      if (!p.toLowerCase().includes(PRINTER_INTERFACE_GUID)) continue
      const parts = p.split('#')
      const serial = parts.length >= 3 ? parts[2] : ''
      if (serial) found.push({ serial, path: p })
    }
  }
  return { devices: found, readable: !sawPath || sawStatus }
}

let handle: unknown = null
let openSerial = ''

const reply = (m: CableWorkerReply): void => { parentPort?.postMessage(m) }

parentPort?.on('message', (req: CableWorkerRequest) => {
  try {
    if (req.cmd === 'list') {
      const seen = devicesOnCable()
      if (!seen.readable) { reply({ id: req.id, ok: false, code: 'cableListUnreadable', detail: LOCALE_DETAIL }); return }
      reply({ id: req.id, ok: true, serials: seen.devices.map(d => d.serial) })
      return
    }

    if (req.cmd === 'open') {
      if (handle) { reply({ id: req.id, ok: false, code: 'cableAlreadyOpen', detail: openSerial }); return }
      const seen = devicesOnCable()
      if (!seen.readable) { reply({ id: req.id, ok: false, code: 'cableListUnreadable', detail: LOCALE_DETAIL }); return }
      const devices = seen.devices
      /* 🔴 A DETAIL ON EVERY REFUSAL, INCLUDING THIS ONE. The message an operator reads
         interpolates `detail ?? code`, so a refusal with no detail reached him as the bare word
         "cableNoDevice" — a developer's identifier, on the single most ordinary cable failure
         there is. Every other reply here carries one; this was the gap. */
      if (devices.length === 0) {
        reply({ id: req.id, ok: false, code: 'cableNoDevice', detail: `looking for ${req.serial}; no Skycut is on a cable right now` })
        return
      }
      const wanted = devices.find(d => d.serial === req.serial)
      if (!wanted) {
        reply({
          id: req.id, ok: false, code: 'cableSerialNotFound',
          detail: `${req.serial}; on the cable now: ${devices.map(d => d.serial).join(', ')}`,
        })
        return
      }
      const h = CreateFileW(wanted.path, GENERIC_WRITE, FILE_SHARE_READ_WRITE, null, OPEN_EXISTING, 0, null)
      const addr = BigInt(koffi.address(h))
      if (addr === (1n << 64n) - 1n || addr === 0n) {
        reply({ id: req.id, ok: false, code: 'cableOpenFailed', detail: `Windows error ${GetLastError()}` })
        return
      }
      handle = h
      openSerial = wanted.serial
      reply({ id: req.id, ok: true, device: wanted.path })
      return
    }

    if (req.cmd === 'write') {
      if (!handle) {
        reply({ id: req.id, ok: false, code: 'cableNotOpen', detail: 'the cable was not open when PressKit tried to send down it' })
        return
      }
      const buf = Buffer.from(req.bytes)
      const written = [0]
      const ok = WriteFile(handle, buf, buf.length, written, null)
      if (!ok) {
        reply({ id: req.id, ok: false, code: 'cableWriteFailed', detail: `Windows error ${GetLastError()}` })
        return
      }
      /* A short write is a failure here and not something to loop over: looping would resend part
         of a chunk the machine may already hold, and the protocol's chunks are not resumable. */
      if (written[0] !== buf.length) {
        reply({ id: req.id, ok: false, code: 'cableWriteShort', detail: `${written[0]} of ${buf.length} bytes` })
        return
      }
      reply({ id: req.id, ok: true, written: written[0] })
      return
    }

    if (req.cmd === 'close') {
      if (handle) { CloseHandle(handle); handle = null; openSerial = '' }
      reply({ id: req.id, ok: true })
      return
    }
  } catch (e) {
    reply({ id: req.id, ok: false, code: 'cableWorkerFault', detail: (e as Error).message })
  }
})

/* 🔴 THE HANDLE IS CLOSED ON THE WAY OUT, because a worker shares the process's handle table: a
   thread that simply ends leaves the device held open, and the next send — or SignMaster — finds
   it busy for as long as the app runs. */
process.on('exit', () => { if (handle) { try { CloseHandle(handle) } catch { /* going down anyway */ } } })
