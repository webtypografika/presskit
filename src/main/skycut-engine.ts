/*
 * ─────────────────────────────────────────────────────────────────────────────
 * SKYCUT ENGINE — the machine cards, the socket, and the pacing. Nothing else.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * `skycut-protocol.ts` turns millimetres into bytes and opens nothing. This file
 * is the layer underneath it: it holds the machines (name, ADDRESS, and every
 * per-machine fact the protocol needs), reads the handover file off disk, and
 * writes the finished stream down a TCP socket at the pace the manufacturer's
 * own software uses. It computes no geometry. If you find arithmetic on
 * millimetres in here, it is in the wrong file.
 *
 * ─── WHAT WAS MEASURED ON THE OWNER'S OWN D60, 06/10/2026 ───
 *
 *   • Plain TCP, port 8080. No handshake, no password, no greeting.
 *   • THE MACHINE NEVER SENDS ANYTHING BACK. Not an acknowledgement, not a
 *     status, not an error. Ever.
 *   • 1024-byte chunks with ~450 ms pauses, one TCP connection per job. An
 *     independent reverse-engineering project measured 452 ms across 13 chunks,
 *     so the pacing is corroborated, not guessed.
 *   • A connection that opens and is closed again having sent ZERO BYTES is how
 *     the live test confirmed the machine was there without moving anything.
 *     That is `probeMachine` below, and it is why it is a separate action.
 *
 * ─── 🔴 WHAT THIS LAYER MAY NEVER CLAIM ───
 *
 * The machine never answers, so NO OUTCOME HERE IS EVIDENCE THE JOB WAS CUT. A
 * completed send proves exactly one thing: the bytes left PressKit. Every string
 * in this file says "sent", never "cut", never "done", never "finished". An
 * operator who reads "Done" walks away from a knife that may never have moved.
 *
 * ─── 🔴 THE THREE SAFETY RULES, AND WHERE EACH ONE LIVES ───
 *
 *  1. NO PRESSURE COMMAND, EVER. There is no force or pressure field in the
 *     machine record — not here and not in the protocol's `SkycutMachine`. It
 *     cannot be sent by accident because there is nothing to send. The protocol
 *     re-checks the finished stream for force opcodes; this file adds no command
 *     of its own to the stream at all (see `sendStreamToMachine`: it writes the
 *     protocol's chunks verbatim and appends nothing).
 *  2. NO HEAD-DOWN JOB WITHOUT AN OPERATOR'S CONFIRMATION of what is fitted in
 *     the head. Enforced in `planSkycutJob`, which refuses `bladeNotConfirmed`
 *     for every mode whose `SKYCUT_EMIT_MODES` entry says `needsHeadAnswer`.
 *     This file never stores that answer and never carries it over from a
 *     previous send: it arrives with each IPC call or the plan is refused.
 *     WHICH mode puts the head down is the protocol's declared fact, never a
 *     comparison written here; the only mode that emits no head-down command is
 *     `SKYCUT_DRY_RUN_MODE`, which is also what an absent mode falls back to in
 *     `skycut:planJob` below.
 *  3. THE FOOTPRINT IS STATED IN MILLIMETRES BEFORE ANYTHING IS SENT. Enforced
 *     structurally, not by UI convention: `planJob` returns a `planToken` that
 *     covers the footprint, the machine, the mode and the file on disk, and
 *     `send` refuses without a matching one. A caller that has not planned —
 *     and therefore has nothing to have shown anybody — cannot send. If the
 *     file changed on disk between the plan and the send, the token no longer
 *     matches and the send is refused rather than quietly cutting new geometry
 *     against an old footprint.
 *
 * ─── 🔴 AND THE ONE FOR THIS BUILD ───
 *
 * NOTHING MAY REACH A REAL MACHINE DURING DEVELOPMENT. The owner's D60 sits on
 * the LAN with a knife in it. No address is compiled into this file, no default
 * host is filled in (`host: ''` in every preset, which `validateAddress`
 * refuses), and nothing in this file scans, discovers or broadcasts. The only
 * addresses this code has ever connected to are 127.0.0.1 ports opened by
 * `scripts/skycut-loopback-test.mjs`.
 *
 * ─── 🔴 NOT THROUGH THE LOCAL HTTP SERVER ───
 *
 * `src/main/index.ts` runs a server on 127.0.0.1:17824 with
 * `Access-Control-Allow-Origin: *` and no authentication, which any web page in
 * any browser can call. NOTHING in this file is reachable from it. Every entry
 * point below is an `ipcMain.handle`, which only PressKit's own renderer can
 * invoke; this file adds no route, no path and no listener to that server, and
 * does not import it. The exposure is a known, separate decision — this feature
 * deliberately does not widen it.
 *
 * ─── WHY THE ADDRESS IS HERE AND NOT IN PRESSCAL ───
 *
 * PressCal runs in a browser and cannot open a socket to a device at all. It
 * names WHICH machine a job is for; this app knows HOW to reach it. So the
 * handover file carries no address, and the address never travels with the job.
 */

/* Types only — erased at build, so this module pulls no Electron runtime in and
   can be bundled for the loopback test with `./settings` stubbed. */
import type { IpcMain, IpcMainInvokeEvent } from 'electron'
import { createConnection, type Socket } from 'net'
/* 🔴 NOT A CIRCLE AT RUNTIME. `skycut-cable` takes only TYPES from this file (`import type`,
   which is erased), so nothing here waits on a half-built module when the app starts. */
import { openCable, type SkycutWire } from './skycut-cable'
import { readFile, readdir, stat } from 'fs/promises'
import { join } from 'path'
import { createHash } from 'crypto'
import { store } from './settings'
import {
  parseCutFile,
  planSkycutJob,
  emitSkycutStream,
  describeSkycutPlan,
  asciiBytes,
  SKYCUT_MACHINE_PRESETS,
  SKYCUT_DRY_RUN_MODE,
  SKYCUT_AXIS_CONVENTIONS,
  SKYCUT_MARK_ARG_ORDERS,
  isSkycutAxisConvention,
  isSkycutMarkArgOrder,
  skycutModeIsHeadDown,
  type SkycutMachine,
  type SkycutEmitMode,
  type SkycutPlan,
  type SkycutRefusal,
  type SkycutRefusalCode,
  type SkycutNote,
  type SkycutChunk,
  type CutJobJson,
  type CutJobMachineJson,
} from './skycut-protocol'

// ─── The machine record: the protocol's facts, plus how to reach it ─────────

/* THE FIRST MACHINE RECORD IN THIS APP. PressKit has never had the concept, so
 * the shape is worth drawing deliberately rather than growing.
 *
 * It is the protocol's `SkycutMachine` — units per mm, axis convention, mark
 * scan opcode and argument order, chunk size, chunk pause, maximum material,
 * speed, measured speeds, provenance — PLUS the four facts that only matter to
 * something that opens a socket. The split is the same one as the file layout:
 * the protocol knows the machine's LANGUAGE, this layer knows its ADDRESS.
 *
 * On "maximum material and blade travel": that is `maxMaterialMm` on the
 * protocol record, and the two numbers are exactly those — `w` is how wide a
 * material the machine takes, `h` is how far the head can travel along it. One
 * field, because they are one rectangle, and `null` while nobody has measured
 * them, which makes the plan SAY the limit is unknown instead of silently
 * skipping the check.
 *
 * 🔴 NOTE WHAT IS STILL NOT HERE: no force, no pressure. «την πίεση την έχω
 * ρυθμίσει εγώ» — the pressure is set on the machine, by him, and the software
 * has no field in which to disagree. */
export interface SkycutMachineRecord extends SkycutMachine {
  /* IP address or hostname. Empty on every preset: nobody's address is a
     sensible default, and an empty host is refused by `validateAddress`, so a
     half-filled card cannot send. */
  host: string
  /* 8080 on his D60, measured. Still per-machine: it is a device setting. */
  port: number
  /* How long to wait for the TCP connection itself. A machine that is off, or
     on another subnet, otherwise leaves the operator watching a spinner. */
  connectTimeoutMs: number
  /* How long one chunk may take to reach the kernel before we give up. This is
     NOT a wait for a reply — there is never a reply. It is the guard against a
     socket that has stopped draining because the machine stopped reading. */
  writeTimeoutMs: number
  /* 🔴 WHICH ROAD THE JOB TAKES, AND WHY IT IS A FIELD AND NOT A GUESS.
     Not every Skycut has a network card — the ones that do not are driven down a USB cable, and
     that is the ordinary case for a buyer who did not pay for the module. 'network' is the
     default for every card that predates this field, which is every card already on disk: a
     machine that has been sending over Wi-Fi for weeks must not change roads because PressKit
     updated. */
  transport: 'network' | 'cable'
  /* The machine's own serial, as Windows reports it (SKYCUT_B9FA and the like). Empty on a
     network card.
     🔴 THE SERIAL IS THE MACHINE; THE DEVICE PATH IS NOT. The path that actually reaches it
     carries the socket it is plugged into and changes when it moves. A path written on a card is
     a path that will one day open nothing — or, worse, the OTHER machine. So the card holds the
     serial and the device is found again, live, every time something is sent. */
  cableSerial: string
}

/**
 * How long one chunk may sit in a BLOCKING Windows write before the cable gives up.
 *
 * 🔴 NOT THE SOCKET'S 10 SECONDS, AND THE DIFFERENCE IS NOT A DETAIL. On a socket that timeout
 * measures how long Node needs to hand bytes to the kernel, which is microseconds; it exists to
 * catch a socket that has stopped draining. On a cable the SAME call blocks until the machine has
 * chewed through enough of its own buffer to take more — the small buffer that is the entire
 * reason the stream is paced at all. So on this road the timeout is measuring the machine's
 * CUTTING, and ten seconds of blade time inside one 1 KB chunk is ordinary in dense slow work.
 *
 * 🔴 A FALSE TIMEOUT IS THE EXPENSIVE DIRECTION. It abandons a healthy stream, tells the operator
 * to power-cycle, and leaves a sheet half cut that nothing can resume — it MANUFACTURES the
 * outcome it exists to detect. A real hang, by contrast, is in front of him: the machine has
 * stopped moving. So this is generous on purpose.
 *
 * ⚠️ 60 s IS A JUDGEMENT, NOT A MEASUREMENT. Nothing has yet been cut over this road. Time a real
 * dense job's worst chunk during commissioning and put the measured figure here, the way
 * `connectTimeoutMs` got its 20 s. Until then it is the reason a Stop pressed during a blocked
 * write can take up to a minute to be obeyed, which the operator is told in those words.
 */
const CABLE_WRITE_TIMEOUT_MS = 60000

/**
 * What to tell an operator when a thread may have been abandoned inside a Windows call.
 *
 * 🔴 AND WHAT **NOT** TO TELL HIM. The first version of this sentence ended "nothing will be able
 * to open the cutter - not this app and not SignMaster". That is FALSE, and falsely reassuring in
 * the dangerous direction: the device is opened with FILE_SHARE_READ|WRITE, so a second open
 * SUCCEEDS. He would switch the machine off and on as told, press Cut, watch it open fine, and
 * conclude the warning was stale - while the abandoned thread can still be inside `WriteFile`
 * with a chunk outstanding, which the power-cycled machine will happily drain INTO HIS NEW JOB.
 *
 * The share mode stays as it is on purpose. Exclusive access would make a leak truly lock the
 * machine until PressKit is restarted, and a leak is the likelier accident; recoverability beats
 * detection here. The honest consequence of that choice is that nothing in this process can warn
 * him at open time, which is exactly why it has to be said HERE, at the moment it happens.
 */
const CABLE_HELD_REMEDY =
  ' A thread inside Windows may still be holding this cable with a chunk outstanding. Nothing ' +
  'here can take it back, and because the cutter allows shared access a new send would APPEAR ' +
  'to work while those stray bytes can still land on top of it. Close PressKit and open it ' +
  'again before you send to this machine.'

/* Transport defaults, in one place, applied to every preset by `map`. */
const TRANSPORT_DEFAULTS = {
  host: '',
  port: 8080,
  /* 🔴 20 s, NOT 5 s, AND THE REASON IS A MEASUREMENT. 30/12/2026: his wireless
   * link degraded badly (a media player and Bluetooth headphones had joined the
   * 2.4 GHz band the machine is stuck on). Timed TCP opens to the real D60 that
   * evening ranged from 12 ms to 15 SECONDS — the same machine, minutes apart.
   * At the old 5 s the app gave up on a machine that was there and answering,
   * and the operator read "could not reach" and went hunting a fault that did
   * not exist. Patience is free; a wrong diagnosis is not.
   *
   * This is not a licence to send down a bad line: `checkLine` runs first and
   * refuses a line this slow outright. The long timeout is for the case where
   * the line passed the check and then takes its time on the real connection. */
  connectTimeoutMs: 20000,
  writeTimeoutMs: 10000,
  /* The network, because that is what every machine in the preset table was measured on and
     because a cable card cannot be filled in from a table at all — it needs a serial that only
     the machine in front of the operator can supply. */
  transport: 'network',
  cableSerial: '',
} as const

/* 🔴 PRESETS ARE DATA, NOT BRANCHES. This is a table of starting values a user
 * picks from once; after that every field belongs to him and is edited on the
 * card. There is no `if (model === 'D60')` anywhere in this file or in the
 * protocol — grep for `model` and you will find it read only for display and
 * for a refusal's detail string. That is the whole point: when his D24 turns out
 * to want a different mark opcode, it is a settings edit, not a release. */
export const SKYCUT_MACHINE_PRESETS_WITH_TRANSPORT: SkycutMachineRecord[] =
  SKYCUT_MACHINE_PRESETS.map((m) => ({ ...m, ...TRANSPORT_DEFAULTS }))

/* Flat dotted keys, no schema, already per-profile — the store this app has
   always had. Two keys, both arrays/strings of plain JSON. */
const MACHINES_KEY = 'skycut.machines'
const ACTIVE_KEY = 'skycut.activeMachineId'

/* The handover file's fixed suffix. Checked before parsing so a mis-picked PDF
   or a half-written temp file is refused by name rather than parsed hopefully. */
const CUT_FILE_SUFFIX = '.cut.json'

// ─── Refusals: the transport's own codes, next to the protocol's ────────────

/* Same discipline as the protocol module: a code the renderer can render, never
   a sentence, and never a throw. A throw up through IPC arrives at the renderer
   as a blank failure, which is the one outcome that teaches an operator
   nothing. */
export type SkycutTransportRefusalCode =
  /* ── The machine card ── */
  | 'machineNotFound'
  | 'machineRecordMalformed'
  | 'hostMissing'
  | 'hostInvalid'
  | 'portInvalid'
  | 'timeoutInvalid'
  /* ── The handover file ── */
  | 'cutFilePathInvalid'
  | 'cutFileWrongSuffix'
  | 'cutFileUnreadable'
  | 'cutFileNotJson'
  /* ── Safety rule 3, as a mechanism ── */
  /* No token: the caller never planned, so nothing was ever shown to anybody. */
  | 'planTokenMissing'
  /* The token does not match this file, this machine and this mode. Either the
     file changed on disk since the footprint was read out, or the send is for
     something other than what was planned. */
  | 'planTokenMismatch'
  /* ── The socket ── */
  | 'connectTimeout'
  | 'connectFailed'
  | 'writeTimeout'
  | 'writeFailed'
  | 'socketClosedEarly'
  /* The line answered, but not well enough to carry a job to the end. Measured
     before a single byte is sent, and the only refusal here that is about the
     QUALITY of the path rather than its existence. See `checkLine`. */
  | 'lineUnreliable'
  /* ── The cable ── */
  /* 🔴 THEIR OWN WORDS, DELIBERATELY. A cable fault must never arrive wearing `connectFailed` or
     `hostInvalid`: "could not reach 192.168.1.251" on a machine wired to the bench sends the
     operator to the router to hunt a fault that is in a socket underneath it. */
  /** Nothing of this family is on a cable at all. */
  | 'cableNoDevice'
  /** The card names a serial; that serial is not plugged in right now. The detail says what is. */
  | 'cableSerialNotFound'
  /** Windows refused to open it. The detail carries its own error number. */
  | 'cableOpenFailed'
  | 'cableAlreadyOpen'
  | 'cableNotOpen'
  | 'cableWriteFailed'
  /** Part of a chunk went. NOT retried: the protocol's chunks are not resumable, and resending
      part of one lands a second stream on top of the first. */
  | 'cableWriteShort'
  /** The write never came back. The machine is probably still holding what it swallowed. */
  | 'cableWriteTimeout'
  /** This build cannot drive a cable — not Windows, or the library is missing. */
  | 'cableNotSupported'
  /** Asked something address-shaped of a cable card. NOT `cableNotSupported`, whose sentence
      tells the operator to update PressKit — which would be a lie about a build that drives the
      cable perfectly well and was simply asked to ping an address that does not exist. */
  | 'cableHasNoAddress'
  /** Windows listed devices in words this build cannot read — a non-English installation. The
      honest answer, and emphatically NOT `cableNoDevice`: "nothing is plugged in" sends the
      operator to check a cable that is fine. */
  | 'cableListUnreadable'
  | 'cableWorkerFault'

  /* ── The send itself ── */
  /* One stream per machine at a time. Two interleaved streams down one socket
     are not two jobs, they are garbage coordinates. */
  | 'sendAlreadyRunning'
  | 'sendNotFound'
  /* The operator pressed "Stop sending". Not an error; reported as its own
     outcome because a half-sent job is its own situation. */
  | 'stoppedByOperator'

export interface SkycutEngineRefusal {
  code: SkycutRefusalCode | SkycutTransportRefusalCode
  detail?: string
}

const refuse = (
  code: SkycutRefusalCode | SkycutTransportRefusalCode,
  detail?: string,
): SkycutEngineRefusal => (detail === undefined ? { code } : { code, detail })

// ─── Reading and validating a stored machine record ─────────────────────────

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

const isStr = (v: unknown): v is string => typeof v === 'string'

/* `electron-store` has no schema in this app, so anything may be sitting under
   `skycut.machines` — a hand-edited config, a half-written card, a record from a
   future version. Validated on the way out of the store rather than trusted,
   and a broken record is REPORTED, not skipped: a machine that silently
   disappears from the list is a machine somebody will re-add by hand with
   different numbers. */
/** Exported for `scripts/axis-one-source-check.mjs`, which is the only thing keeping the rule
 *  below true — there is no unit-test runner in this app. Not part of the IPC surface. */
export function coerceRecord(raw: unknown): { ok: true; record: SkycutMachineRecord } | { ok: false; refusals: SkycutEngineRefusal[] } {
  if (!isObj(raw)) return { ok: false, refusals: [refuse('machineRecordMalformed', 'not an object')] }

  const bad: string[] = []
  const need = <T,>(key: string, test: (v: unknown) => v is T): T | undefined => {
    const v = raw[key]
    if (!test(v)) {
      bad.push(key)
      return undefined
    }
    return v
  }

  const id = need('id', isStr)
  const label = need('label', isStr)
  const model = need('model', isStr)
  const unitsPerMm = need('unitsPerMm', isNum)
  const markScanOpcode = need('markScanOpcode', isStr)
  const chunkBytes = need('chunkBytes', isNum)
  const chunkPauseMs = need('chunkPauseMs', isNum)
  const host = need('host', isStr)
  const port = need('port', isNum)

  if (bad.length > 0) {
    return { ok: false, refusals: [refuse('machineRecordMalformed', bad.join(', '))] }
  }

  /* 🔴 THE TWO FIELDS THAT ARE UNIONS IN THE TYPE AND PLAIN STRINGS ON DISK,
     AND THE DEFECT THAT WAS HERE UNTIL 08/10/2026.
     Both of these used to be checked only with `isStr` and then CAST to their
     union — `axisConvention as SkycutMachine['axisConvention']`. A stored card
     carrying `axisConvention: 'banana'` therefore passed straight through
     validation, straight into the transform, and inherited the fallback
     convention in `mmToMachine`'s switch. That is a mirror image on an
     asymmetric shape, with no error anywhere and a machine that never answers.
     Reachable without any exotic scenario: this app's store is a flat JSON file
     with no schema, so a hand edit or a card written by another version of
     PressKit gets there.
     Refused by NAME now, with the offending word and the accepted words in the
     detail, because "a machine card is unreadable" is not something an operator
     can act on and "axisConvention 'banana'" is. */
  /* 🔴 WHICH WAY THE AXES RUN IS DECIDED BY THE MODEL'S ROW, AND BY NOTHING THAT ARRIVES.
     THE RUN THIS COST, 09/10/2026. 2.3.46 shipped the corrected quarter turn on the D60's row.
     It changed nothing, because a word was sitting on the other side of this function: the owner
     had typed one into PressCal's machine card while we were hunting a mirror, PressCal wrote it
     into the handover file, `machineFromFile` spread it OVER the preset, and the fix was invisible.
     He installed, ran the test, and said «δεν γύρισε 180, πάλι το ίδιο». PressCal no longer sends
     it — but a stored card does the same thing by another door, and there is one on this disk
     right now: his active card carries `swapInvertFromSheet`, which has determinant −1 and MIRRORS.
     Nothing reaches it today (`cutFromFile` passes no card, so the file's model decides), which is
     precisely why it would have been found the hard way.
     So: one source of truth, and it is the table. A record naming a model we have a row for gets
     that row's convention, whatever it carried — the store has no schema, a card can be older than
     the correction, hand-edited, or written by another build, and none of those know the machine
     better than the row does.
     ⚠️ IGNORED, NOT REFUSED, and the difference matters: his own active card disagrees, so refusing
     a disagreement would refuse his cut. The disagreement is logged and the geometry is right.
     ⚠️ AND AN UNKNOWN MODEL STILL GOES THROUGH THE OLD GATE. With no row there is nothing better to
     trust, so the word is validated BY NAME exactly as before — never coerced to a default, since
     every default this file ever had was one of the two that mirror. */
  const modelRow = model === undefined
    ? undefined
    : SKYCUT_MACHINE_PRESETS_WITH_TRANSPORT.find(
        (pr) => pr.id === PRESSCAL_MODEL_PRESET[model.trim().toLowerCase()],
      )
  let axisConvention: SkycutMachineRecord['axisConvention']
  if (modelRow) {
    axisConvention = modelRow.axisConvention
    if (raw.axisConvention !== undefined && raw.axisConvention !== modelRow.axisConvention) {
      console.warn(
        '[skycut] the card for model ' + JSON.stringify(model) + ' carries axisConvention ' +
          JSON.stringify(raw.axisConvention) + ' - ignored, the model row says ' +
          JSON.stringify(modelRow.axisConvention),
      )
    }
  } else if (!isSkycutAxisConvention(raw.axisConvention)) {
    return {
      ok: false,
      refusals: [
        refuse(
          'axisConventionUnknown',
          `${JSON.stringify(raw.axisConvention)} on card ${JSON.stringify(raw.label ?? raw.id ?? '')}` +
            ` - this build knows ${SKYCUT_AXIS_CONVENTIONS.join(', ')}`,
        ),
      ],
    }
  } else {
    axisConvention = raw.axisConvention
  }
  const markScanArgs = raw.markScanArgs
  if (!isSkycutMarkArgOrder(markScanArgs)) {
    return {
      ok: false,
      refusals: [
        refuse(
          'markScanArgsUnknown',
          `${JSON.stringify(markScanArgs)} on card ${JSON.stringify(raw.label ?? raw.id ?? '')}` +
            ` - this build knows ${SKYCUT_MARK_ARG_ORDERS.join(', ')}`,
        ),
      ],
    }
  }

  /* The optional-by-design fields. `null` is a real, meaningful value on three
     of them — "nobody has measured this" — so it is preserved rather than
     filled in. A missing field becomes `null` for the same reason: an invented
     number here is a wrong number on screen that looks measured. */
  const maxMaterialMm =
    isObj(raw.maxMaterialMm) && isNum(raw.maxMaterialMm.w) && isNum(raw.maxMaterialMm.h)
      ? { w: raw.maxMaterialMm.w, h: raw.maxMaterialMm.h }
      : null

  return {
    ok: true,
    record: {
      id: id!,
      label: label!,
      model: model!,
      unitsPerMm: unitsPerMm!,
      /* No cast: both of these are narrowed by the guards above, so the type
         here is the type that was checked. */
      axisConvention,
      markScanOpcode: markScanOpcode!,
      markScanArgs,
      chunkBytes: chunkBytes!,
      chunkPauseMs: chunkPauseMs!,
      maxMaterialMm,
      speedVs: isNum(raw.speedVs) ? raw.speedVs : null,
      cutSpeedMmPerSec: isNum(raw.cutSpeedMmPerSec) ? raw.cutSpeedMmPerSec : null,
      travelSpeedMmPerSec: isNum(raw.travelSpeedMmPerSec) ? raw.travelSpeedMmPerSec : null,
      /* Unlike the two fields above, an unrecognised provenance is NOT refused —
         it falls back to `'thirdParty'`, which is the cautious direction: the
         screen then says this card's numbers were not measured by us, and the
         plan carries the `profileThirdParty` note. Only `'measuredHere'` claims
         anything, and only the exact word earns it. Nothing about the geometry
         depends on this field. */
      provenance: raw.provenance === 'measuredHere' ? 'measuredHere' : 'thirdParty',
      host: host!,
      port: port!,
      connectTimeoutMs: isNum(raw.connectTimeoutMs) ? raw.connectTimeoutMs : TRANSPORT_DEFAULTS.connectTimeoutMs,
      writeTimeoutMs: isNum(raw.writeTimeoutMs) ? raw.writeTimeoutMs : TRANSPORT_DEFAULTS.writeTimeoutMs,
      /* 🔴 MISSING IS NOT WRONG. Every card written before this field existed has no
         `transport` at all, and those cards are network cards — defaulting them is the only
         behaviour that does not break a working machine on update.
         ⚠️ AND ANY OTHER WORD BECOMES 'network' HERE, which is a COERCION and not the refusal
         an earlier version of this comment claimed. That is deliberate and it is the safe
         direction — an unknown word must never open a cable — but the loud refusal belongs
         where the word enters the system from outside: `parseCutFile` refuses an unknown
         `transport` by name, which is the door a hand-edited file comes through. This one is
         the store's own record, written by this app. */
      transport: raw.transport === 'cable' ? 'cable' : 'network',
      cableSerial: isStr(raw.cableSerial) ? raw.cableSerial : '',
    },
  }
}

export interface StoredMachines {
  machines: SkycutMachineRecord[]
  /* Rows that did not survive validation, with the reason, so the screen can
     say "one machine card is unreadable" instead of losing it in silence. */
  broken: { index: number; refusals: SkycutEngineRefusal[] }[]
  activeMachineId: string | null
}

function loadMachines(): StoredMachines {
  const raw = store.get(MACHINES_KEY)
  const rows = Array.isArray(raw) ? raw : []
  const machines: SkycutMachineRecord[] = []
  const broken: StoredMachines['broken'] = []
  rows.forEach((row, index) => {
    const r = coerceRecord(row)
    if (r.ok) machines.push(r.record)
    else broken.push({ index, refusals: r.refusals })
  })
  const active = store.get(ACTIVE_KEY)
  return { machines, broken, activeMachineId: isStr(active) ? active : null }
}

function findMachine(machineId: string): { ok: true; machine: SkycutMachineRecord } | { ok: false; refusals: SkycutEngineRefusal[] } {
  const { machines } = loadMachines()
  const m = machines.find((x) => x.id === machineId)
  if (!m) return { ok: false, refusals: [refuse('machineNotFound', machineId)] }
  return { ok: true, machine: m }
}

/* ─── THE MACHINE OUT OF THE HANDOVER FILE ───────────────────────────────────
 *
 * 🔴 THIS IS WHY THIS APP HAS NO MACHINE CARD ANY MORE. The owner set the
 * machine up once, in PressCal, and said so: «η μηχανή στήνεται στο presscal και
 * πάει στο presskit αθόρυβα… όλες οι ρυθμίσεις να γίνονται από το presscal». The
 * file names WHICH machine and WHERE it is; everything about HOW TO SPEAK to it
 * is resolved here, from the preset table, and never travels.
 *
 * 🔴 A TABLE, NOT A BRANCH, and the file's header rule is the reason: «PRESETS
 * ARE DATA, NOT BRANCHES… There is no `if (model === 'D60')` anywhere in this
 * file». This map is the same kind of data — two spellings of one machine — so a
 * third model is a row, not a release.
 *
 * ⚠️ THE TWO APPS SPELL THE MODEL DIFFERENTLY ON PURPOSE. PressCal's presets are
 * the owner's shorthand ('d60'); this app's are profile ids ('skycut-d60'). The
 * mapping lives on THIS side because this is the side that knows what a model
 * means. A spelling with no row is REFUSED BY NAME — never resolved to the
 * nearest machine: the camera-scan opcode differs across this family (TB25 on
 * the D60, TB26 on the D24), nothing in it ever answers back, and a wrong opcode
 * is therefore not an error but silence. */
const PRESSCAL_MODEL_PRESET: Record<string, string> = {
  d60: 'skycut-d60',
  d24: 'skycut-d24',
  /* ⚠️ NO d48 ROW, AND THAT IS THE CORRECT STATE. PressCal offers a D48 preset
     for its own geometry — the owner can quote a job on one — but nobody has
     measured a D48's command set, so there is no profile to resolve it to. It is
     refused by name until somebody does. */
}

/**
 * PLAN A CUT FILE AND SEND IT, IN ONE CALL — what PressCal's Cut button reaches.
 *
 * 🔴 WHY THIS EXISTS AND WHY IT IS NOT A SHORTCUT PAST A SAFETY RULE. The three-step ceremony in
 * the tab — pick, plan, read the millimetres, send — belongs to a screen where nothing else knows
 * what the job is. PressCal is not that screen: the operator is looking at the montage he just
 * built, the card states the footprint, the shapes and the cut length, and HE PRESSED CUT ON IT.
 * The owner's instruction, 08/10/2026: «η μηχανή στήνεται στο presscal και πάει στο presskit
 * αθόρυβα. Πατάς στο presskit ένα κουμπί, τέλος» — then plainer still: «καμία σχέση δεν έχει το
 * presskit… δεν επιβεβαιώνει τίποτα, γιατί όλα γίνονται στο presscal».
 *
 * 🔴 SAFETY RULE 3 IS NOT WEAKENED, IT IS MADE UNCONDITIONAL. The rule is that the footprint is
 * stated in millimetres before anything is sent. In the tab that is enforced by a `planToken`
 * hashing the plan, because minutes can pass between the reading and the press. Here the plan and
 * the send are ATOMIC — nothing can change in between, so there is no window for a token to
 * protect. The footprint comes back in the result for PressCal to show and for the log.
 *
 * 🔴 SAFETY RULE 2 MOVED, AND THE CALLER NOW CARRIES IT. A head-down mode still refuses without
 * `bladeConfirmed`; what changed is who answers. The owner removed the question from this app —
 * «ούτε αυτό για μένα» — on the ground that pressing Cut on the montage in front of him IS the
 * deliberate act. So PressCal states it, and this function does not second-guess the caller. What
 * it must NEVER do is default it to true: an absent answer stays absent and the planner refuses.
 */
export async function cutFromFile(
  filePath: string,
  options: SkycutSendOptions,
): Promise<SkycutSendResult> {
  const empty = {
    sendId: '', chunksSent: 0, chunkTotal: 0, bytesSent: 0,
    byteTotal: 0, elapsedMs: 0, stopped: false,
  }
  /* `null`: the machine comes from the file, which is the only way PressCal works — it never names
     a card here, because cards are not where the machine is set up any more. */
  const built = await buildPlan(filePath, null, options)
  if (!built.ok) {
    return {
      ...empty, ok: false, refusals: built.refusals,
      message: 'Nothing was sent: the job was refused. See the reasons.',
    }
  }
  const f = built.planned.footprintMm
  const footprintLine =
    `Footprint ${(Math.round(f.w * 100) / 100).toFixed(2)} x ${(Math.round(f.h * 100) / 100).toFixed(2)} mm.`
  return sendStreamToMachine({
    machine: built.planned.machine,
    chunks: built.chunks,
    byteTotal: built.planned.byteLength,
    footprintLine,
    headDown: skycutModeIsHeadDown(built.planned.mode),
    /* 🔴 THIS IS THE PATH THAT MATTERS MOST. Every cut the owner sends comes
     * through here — he presses Cut on the montage in PressCal and PressKit
     * never shows him a screen. So this is where a sick line silently turns
     * into a half-cut sheet, and it is where the check earns its keep.
     * Default stands unless PressCal explicitly says 'skip', which it should
     * only do after showing the operator why the line was refused. */
    lineCheck: options?.lineCheck === 'skip' ? 'skip' : 'require',
    /* No renderer asked for this one, so there is nobody to stream progress to. The send is still
       tracked in `activeSends`.
       ⚠️ AND THAT LAST PART IS NOT TRUE YET, so it is written here rather than believed: an
       earlier version of this comment claimed "a PressKit window that is open can still stop
       it". It cannot. No `onProgress` is passed on this path, so every progress event is
       dropped; the floating card that carries the only Stop button in either program renders
       only when `progress` is non-null, and the re-attach effect sets `sending` without ever
       setting `progress`. PressCal has no stop control at all and the local server exposes no
       stop route. So a job started from PressCal cannot be stopped from software on EITHER road
       — this predates the cable and is not caused by it, but the cable is where it hurts, since
       the machine answers nothing and the only remaining stop is the one on the machine. */
  })
}

/** The machine a cut file names, as a validated record — or the reason it is not one. */
type MachineFromFile =
  | { ok: true; machine: SkycutMachineRecord }
  /* 🔴 ABSENT IS ITS OWN ANSWER, NOT A REFUSAL. Every file written before
     08/10/2026 names no machine, and so does any job with no cutter on it. The
     caller falls back to the machine the operator picked; collapsing this into a
     refusal would turn every old file on his disk into an error. */
  | { ok: false; absent: true }
  | { ok: false; absent: false; refusals: SkycutEngineRefusal[] }

function machineFromFile(block: CutJobMachineJson | undefined): MachineFromFile {
  if (!block) return { ok: false, absent: true }
  const model = (block.model ?? '').trim()
  if (model === '') return { ok: false, absent: false, refusals: [refuse('machineModelUnknown', '(none given)')] }
  const presetId = PRESSCAL_MODEL_PRESET[model.toLowerCase()]
  const preset = presetId
    ? SKYCUT_MACHINE_PRESETS_WITH_TRANSPORT.find((p) => p.id === presetId)
    : undefined
  if (!preset) return { ok: false, absent: false, refusals: [refuse('machineModelUnknown', model)] }

  /* The limits, width-wise only. 🔴 WHICH OF HIS FOUR BINDS THIS JOB is decided
     in PressCal, which knows whether the job has camera marks; what reaches here
     is the narrowest one that applies, and the narrowest of a set is still a
     true upper bound for any job. A 0 means he left that box empty — "do not
     check" — so zeros are dropped rather than minimised into a limit of nothing.
     `h` stays null: material LENGTH is measured by nobody, by design. */
  const widths = block.limitsMm
    ? [block.limitsMm.opening, block.limitsMm.material, block.limitsMm.bladeTravel, block.limitsMm.cameraTravel]
      .filter((v) => Number.isFinite(v) && v > 0)
    : []
  const maxMaterialMm = widths.length > 0 ? { w: Math.min(...widths), h: null } : null

  /* Through `coerceRecord` like any stored card, so a file cannot reach the
     transport a route that skips the validation a typed card goes through.
     The id is synthetic and names where it came from, so a refusal about "that
     machine card" points at the file rather than at a card he never made. */
  const cableJob = block.transport === 'cable'
  const candidate = {
    ...preset,
    /* ⚠️ AND NOTHING ABOUT THE AXES COMES FROM THE FILE. It did for one day — 09/10/2026 — on the
       argument that only the owner could say which way his own plotter ran, so his declaration
       travelled with the job. It took one run to disprove: the word he had typed while we were
       hunting a mirror outlived the hunt, rode along in the file, and overrode the corrected turn
       2.3.46 had just shipped. «Δεν γύρισε 180, πάλι το ίδιο.» The file names the MODEL; the
       model's row names the turn, and `coerceRecord` enforces that for every record, from a file
       or from the store. One source of truth, by construction rather than by agreement. */
    /* The id has to separate two cable machines as surely as it separates two addresses —
       `file:d24@:8080` for both would be one card as far as every refusal below is concerned. */
    id: cableJob
      ? `file:${model}@cable:${(block.cableSerial ?? '').trim()}`
      : `file:${model}@${(block.host ?? '').trim()}:${block.port ?? preset.port}`,
    label: (block.label ?? '').trim() || preset.label,
    /* 🔴 A CABLE JOB GETS NO ADDRESS HERE EITHER, WHATEVER THE FILE SAYS — the same guard as the
       one PressCal now applies when writing, repeated on the receiving side, and not redundantly.
       PressCal stopped EMITTING host/port for a cable job on 31/12/2026, but files written in the
       hour before that still carry all four fields and are sitting in job folders right now; the
       folder list is a documented re-run path, so those files WILL be opened again. A hand-made
       or hand-edited file can carry both too. Dropping the address when the road is the cable
       means no such file can ever route a cable job to an address — which is the whole accident:
       a D24 job on the bench going out over Wi-Fi to whatever answered at the D60's address. */
    host: cableJob ? '' : (block.host ?? '').trim(),
    port: cableJob ? preset.port : (block.port ?? preset.port),
    /* 🔴 ONE WORD EARNS THE CABLE, EVERYTHING ELSE IS THE NETWORK — including a file that has
       never heard of this field, which is every file written before today. A job that has been
       going over Wi-Fi must not change roads because PressKit updated. */
    transport: cableJob ? ('cable' as const) : ('network' as const),
    cableSerial: (block.cableSerial ?? '').trim(),
    maxMaterialMm,
  }
  const r = coerceRecord(candidate)
  if (!r.ok) return { ok: false, absent: false, refusals: r.refusals }
  return { ok: true, machine: r.record }
}

/* An address good enough to hand to `net.createConnection`, and nothing more
   clever than that. Deliberately NOT a reachability test — that is `probe`, it
   costs a connection, and it is the operator's own separate action. */
function validateAddress(m: SkycutMachineRecord): SkycutEngineRefusal[] {
  const out: SkycutEngineRefusal[] = []
  /* 🔴 A CABLE CARD HAS NO ADDRESS, AND DEMANDING ONE WOULD BE A LIE. Everything below is about
     a host and a port; on a cable both are meaningless and an empty host is CORRECT. What a
     cable card must have instead is the serial of the machine it belongs to — without it there
     is nothing to look for, and "the one that is plugged in" is exactly the guess that cuts the
     wrong material the first day two are. The timeouts still apply: they guard the write, and
     the write blocks on a cable too. */
  if (m.transport === 'cable') {
    if (m.cableSerial.trim() === '') out.push(refuse('cableSerialNotFound', `${m.label}: the card names no machine`))
    /* BOTH timeouts, not one. `connectTimeoutMs` is handed to `openCable` as the open timeout,
       so a card carrying a nonsense value would make the open give up instantly or never — and
       it was the one skipped check on this path that something downstream actually reads.
       `writeTimeoutMs` is NOT read on this road — the cable writes against
       CABLE_WRITE_TIMEOUT_MS — and it is still checked here on purpose: one card carries BOTH
       roads' settings, deliberately, so that switching back to the network costs no retyping. A
       nonsense value parked on a cable card would bite the moment he switches back, and refusing
       it here is refusing it while he is looking at the card. */
    if (!Number.isInteger(m.connectTimeoutMs) || m.connectTimeoutMs < 100) {
      out.push(refuse('timeoutInvalid', `connectTimeoutMs=${m.connectTimeoutMs}`))
    }
    if (!Number.isInteger(m.writeTimeoutMs) || m.writeTimeoutMs < 100) {
      out.push(refuse('timeoutInvalid', `writeTimeoutMs=${m.writeTimeoutMs}`))
    }
    return out
  }
  const host = m.host.trim()
  if (host === '') {
    out.push(refuse('hostMissing', m.label))
  } else if (/[\s/\\]/.test(host) || host.includes('://')) {
    /* A pasted `http://10.0.0.1:8080/` is the obvious way to get this wrong, and
       a hostname with a scheme on it resolves to nothing. (No real machine's
       address appears anywhere in this file, not even as an example — one that
       can be copied out of a comment is one that can end up in a field.) */
    out.push(refuse('hostInvalid', host))
  }
  if (!Number.isInteger(m.port) || m.port < 1 || m.port > 65535) {
    out.push(refuse('portInvalid', String(m.port)))
  }
  if (!Number.isInteger(m.connectTimeoutMs) || m.connectTimeoutMs < 100) {
    out.push(refuse('timeoutInvalid', `connectTimeoutMs=${m.connectTimeoutMs}`))
  }
  if (!Number.isInteger(m.writeTimeoutMs) || m.writeTimeoutMs < 100) {
    out.push(refuse('timeoutInvalid', `writeTimeoutMs=${m.writeTimeoutMs}`))
  }
  return out
}

// ─── Reading the handover file ──────────────────────────────────────────────

async function readCutJobFile(filePath: unknown): Promise<
  { ok: true; raw: unknown; sig: string } | { ok: false; refusals: SkycutEngineRefusal[] }
> {
  if (!isStr(filePath) || filePath.trim() === '') {
    return { ok: false, refusals: [refuse('cutFilePathInvalid')] }
  }
  if (!filePath.toLowerCase().endsWith(CUT_FILE_SUFFIX)) {
    return { ok: false, refusals: [refuse('cutFileWrongSuffix', filePath)] }
  }
  let text: string
  let sig: string
  try {
    const st = await stat(filePath)
    /* Size and mtime go into the plan token, so a file PressCal rewrites between
       the plan and the send invalidates the token instead of being cut against a
       footprint somebody read off the old version. */
    sig = `${st.size}:${st.mtimeMs}`
    text = await readFile(filePath, 'utf-8')
  } catch (e) {
    return { ok: false, refusals: [refuse('cutFileUnreadable', String((e as Error)?.message ?? e))] }
  }
  try {
    return { ok: true, raw: JSON.parse(text), sig }
  } catch (e) {
    return { ok: false, refusals: [refuse('cutFileNotJson', String((e as Error)?.message ?? e))] }
  }
}

// ─── Safety rule 3 as a mechanism: the plan token ───────────────────────────

/* 🔴 WHY A TOKEN AND NOT A CHECKBOX.
 *
 * The rule is "always state the drawing's footprint in millimetres before
 * sending" — he once stopped a send because a 150 × 80 test was about to go to a
 * machine loaded with A4. A checkbox in the renderer would satisfy that rule
 * only as long as every future version of the renderer remembers to tick it
 * honestly.
 *
 * So the send does not accept a promise that a footprint was shown; it accepts
 * the fingerprint of the plan that produced one. The token covers the file as it
 * was on disk, the machine it was planned for, the mode, the footprint itself
 * and the length of the resulting stream. A caller that never planned has no
 * token. A caller that planned something else has the wrong token. A file that
 * changed since has a different signature. In all three cases the send is
 * refused with a code the screen can explain, and no socket is opened.
 *
 * 🔴 WHAT THE TOKEN MUST COVER, AND THE HOLE THAT WAS IN IT UNTIL 08/10/2026.
 *
 * Every machine fact that changes THE BYTES has to be in the canonical string
 * below, or the token keeps validating across a change it should have caught.
 * `markScanArgs` — the order the scan command's two arguments go in — was
 * missing. Measured: plan a job, edit the card to swap the order, send with the
 * old token, and the send went through. Height and width the wrong way round is
 * a camera scan of a rectangle nobody printed, and the machine never reports
 * back, so the first evidence is a cut in the wrong place.
 *
 * The rule for anything added to `SkycutMachineRecord` later: if it can change a
 * byte in the stream or a millimetre on screen, it belongs in this list. (Chunk
 * size and pause do not — they change the pacing, not the bytes — and the
 * stream's own `byteLength` is in the list, so a change that adds or removes a
 * command, `VS<n>;` included, invalidates the token on its own.)
 */
function planToken(args: {
  filePath: string
  fileSig: string
  machine: SkycutMachineRecord
  mode: SkycutEmitMode
  plan: SkycutPlan
  byteLength: number
  /* 🔴 THE BYTES THEMSELVES. Everything above this is a field somebody remembered to
     list, and the list was wrong twice in one day: `markScanArgs` was missing, and
     then `speedVs` — measured, a job planned at VS5 was sent with `VS7;` because the
     old token still validated and the two have the SAME byte length, so even
     `byteLength` did not notice. A field list can only ever be as complete as the
     last person's memory. The stream cannot: hash what is actually going out, and any
     machine setting that changes a single byte changes the token, including the ones
     nobody has thought of yet. The named fields stay below because they also catch a
     change that does NOT alter the bytes — a card re-pointed at a different address
     sends identical commands to a different machine, and that must not validate
     either. */
  streamText: string
}): string {
  const f = args.plan.footprintMm
  const canonical = [
    /* v3: the emitted stream itself joined the list, after a field list missed
       `speedVs`. The prefix is bumped so a token from a build with the smaller
       coverage cannot be mistaken for one of these. */
    'presskit-skycut-plan-v3',
    createHash('sha256').update(args.streamText).digest('hex'),
    args.filePath,
    args.fileSig,
    args.machine.id,
    args.machine.host,
    String(args.machine.port),
    String(args.machine.unitsPerMm),
    args.machine.axisConvention,
    args.machine.markScanOpcode,
    /* 🔴 The argument order, which decides whether the scan command goes out as
       `<height>,<width>` or `<width>,<height>`. Covered since 08/10/2026. */
    args.machine.markScanArgs,
    args.mode,
    [f.x, f.y, f.w, f.h].map((n) => (Math.round(n * 1000) / 1000).toFixed(3)).join(','),
    String(args.plan.pointCount),
    String(args.byteLength),
  ].join('|')
  return createHash('sha256').update(canonical).digest('hex')
}

// ─── Planning: everything the operator must read, with nothing connected ────

export interface SkycutPlannedJob {
  machine: SkycutMachineRecord
  mode: SkycutEmitMode
  job: CutJobJson
  /* 🔴 SAFETY RULE 3, in the form that reaches a human. These lines carry the
     footprint in millimetres and must be on screen before the send is armed. */
  description: string[]
  footprintMm: SkycutPlan['footprintMm']
  sheetMm: SkycutPlan['sheet']
  /* The three loading facts, as DATA. `description` already says them in words,
     but a screen that has to show them in a table would otherwise have to pick
     the sentence back apart — and a renderer parsing our own prose is a renderer
     that breaks the day the wording changes. The file has no defaults for these
     (`feedEdgeMissing`, `sideUpMissing`, `mirroredMissing` are refusals), so
     anything that arrives here was stated by PressCal. */
  loading: SkycutPlan['loading']
  contourCount: number
  cutLengthMm: number
  travelMm: number
  lifts: number
  pointCount: number
  estimatedSeconds: number | null
  markScan: SkycutPlan['markScan']
  /* What will actually go down the wire, so the screen can state the size and
     the pacing before anything is opened. */
  byteLength: number
  chunkCount: number
  chunkBytes: number
  chunkPauseMs: number
  /* Pure arithmetic: the pauses dominate, and this is the number that makes a
     big job's dead air visible BEFORE the operator starts waiting on it. */
  estimatedSendSeconds: number
  /* The first and last few commands, for eyeballing. Never the whole stream:
     a megabyte of coordinates through IPC helps nobody. */
  commandSample: string[]
  commandCount: number
  notes: SkycutNote[]
  planToken: string
  /* Why the send cannot go ahead, even though the job itself planned fine —
     today that means the machine card's address. Carried on the PLAN rather
     than refusing it, for two reasons: planning opens no socket, so an address
     is none of its business; and a greyed-out send button must be able to say
     WHY it is greyed out. `send` re-checks all of this itself. */
  sendBlockers: SkycutEngineRefusal[]
  canSend: boolean
}

export type SkycutPlanJobResult =
  | { ok: true; planned: SkycutPlannedJob }
  | { ok: false; refusals: SkycutEngineRefusal[]; notes: SkycutNote[] }

export interface SkycutSendOptions {
  mode: SkycutEmitMode
  /* Safety rule 2. Arrives with every call or the plan is refused; never stored,
     never remembered, never defaulted. */
  bladeConfirmed?: boolean
  /* How many times the blade goes over the same path, 1..SKYCUT_MAX_PASSES. Absent is one.
     Passed through UNVALIDATED on purpose: the protocol refuses a count it will not run, by name,
     and a second opinion here is a second place to disagree. */
  passes?: number
  /* Absent means 'require', which is what every ordinary send uses: measure the
     line first and refuse a bad one. 'skip' is the operator's own informed
     override and is never defaulted or remembered — see `sendStreamToMachine`. */
  lineCheck?: 'require' | 'skip'
}

/* Shared by `planJob` and `send`, so the send cannot possibly plan differently
   from what was shown — same file, same machine, same options, same code. */
async function buildPlan(
  filePath: string,
  /* 🔴 `null` MEANS "TAKE THE MACHINE FROM THE FILE", which is the ordinary path
     since 08/10/2026 — the owner sets the machine up in PressCal and it travels
     with the job, so this app asks for nothing.

     A NON-NULL RECORD WINS OVER THE FILE, deliberately, and it is the safety
     valve: the renderer passes one when the operator picked a machine by hand,
     and — the case that matters — when it could not check that this file belongs
     to the job in front of him. A file is allowed to say which machine it is
     for; it is not allowed to aim this app at an address nobody verified. */
  machine: SkycutMachineRecord | null,
  options: SkycutSendOptions,
): Promise<
  | { ok: true; planned: SkycutPlannedJob; chunks: SkycutChunk[] }
  | { ok: false; refusals: SkycutEngineRefusal[]; notes: SkycutNote[] }
> {
  /* ⚠️ THE FILE IS READ BEFORE THE MACHINE IS KNOWN NOW, which is the opposite
     of the old order and is forced by the change: the file is what names the
     machine. Nothing is sent anywhere in between — this is a read and a parse. */
  const read = await readCutJobFile(filePath)
  if (!read.ok) return { ok: false, refusals: read.refusals, notes: [] }

  const parsed = parseCutFile(read.raw)
  if (!parsed.ok) return { ok: false, refusals: parsed.refusals, notes: [] }

  const fileNotes: SkycutNote[] = []
  let use: SkycutMachineRecord
  if (machine) {
    use = machine
  } else {
    const fromFile = machineFromFile(parsed.file.machine)
    if (!fromFile.ok) {
      /* Absent is the old-file case and is NOT an error — but with no card passed
         in there is genuinely nothing to send to, so it is reported as the note
         it is and the caller is expected to offer a machine. */
      if (fromFile.absent) {
        return { ok: false, refusals: [refuse('machineNotFound', '(the file names none)')], notes: [{ code: 'noMachineInFile' }] }
      }
      return { ok: false, refusals: fromFile.refusals, notes: [] }
    }
    use = fromFile.machine
  }

  /* NOT a reason to refuse a plan — see `sendBlockers`. Collected here so the
     one place that knows about addresses is still `validateAddress`. */
  const sendBlockers = validateAddress(use)

  const planned = planSkycutJob(parsed.file, use, {
    mode: options.mode,
    bladeConfirmed: options.bladeConfirmed,
    passes: options.passes,
  })
  if (!planned.ok) {
    return { ok: false, refusals: planned.refusals, notes: planned.notes }
  }

  const emitted = emitSkycutStream(planned.plan)
  if (!emitted.ok) {
    return { ok: false, refusals: emitted.refusals, notes: planned.plan.notes }
  }

  const plan = planned.plan
  const stream = emitted.stream
  const notes = [...plan.notes, ...stream.notes]
  const chunkCount = stream.chunks.length
  /* The pauses, not the bytes, are what takes the time: a 450 ms gap after every
     chunk but the last. */
  const estimatedSendSeconds = Math.round(((Math.max(0, chunkCount - 1) * use.chunkPauseMs) / 1000) * 10) / 10

  const sample =
    stream.commands.length <= 12
      ? [...stream.commands]
      : [...stream.commands.slice(0, 6), `… ${stream.commands.length - 12} more commands …`, ...stream.commands.slice(-6)]

  return {
    ok: true,
    chunks: stream.chunks,
    planned: {
      /* The machine ACTUALLY used — from the file on the ordinary path. Reporting
         the caller's `machine` here would name a card that may be null, and the
         plan token below would then hash a different machine than the one the
         stream was built for. */
      machine: use,
      mode: options.mode,
      job: plan.job,
      description: [
        ...describeSkycutPlan(plan),
        `Stream: ${stream.byteLength} bytes in ${chunkCount} chunk${chunkCount === 1 ? '' : 's'}` +
          ` of ${use.chunkBytes}, ${use.chunkPauseMs} ms apart`,
        `Sending takes about ${estimatedSendSeconds}s of pacing alone`,
        (use.transport === 'cable'
      /* 🔴 NEVER AN ADDRESS ON A CABLE JOB. This line is what the operator READS before pressing
         Cut, and on a cable an IP is a fabrication — it would send him to the router to check a
         machine that is wired to the bench. What he needs to see is WHICH MACHINE, because he
         has two. */
      ? `Destination: the cable to ${use.cableSerial || '(no machine named)'}`
      : `Destination: ${use.host || '(no address)'}:${use.port}`),
      ],
      footprintMm: plan.footprintMm,
      sheetMm: plan.sheet,
      loading: plan.loading,
      contourCount: plan.contourCount,
      cutLengthMm: plan.cutLengthMm,
      travelMm: plan.travelMm,
      lifts: plan.lifts,
      pointCount: plan.pointCount,
      estimatedSeconds: plan.estimatedSeconds,
      markScan: plan.markScan,
      byteLength: stream.byteLength,
      chunkCount,
      chunkBytes: use.chunkBytes,
      chunkPauseMs: use.chunkPauseMs,
      estimatedSendSeconds,
      commandSample: sample,
      commandCount: stream.commands.length,
      notes,
      sendBlockers,
      canSend: sendBlockers.length === 0,
      planToken: planToken({
        filePath,
        fileSig: read.sig,
        machine: use,
        mode: options.mode,
        plan,
        byteLength: stream.byteLength,
        streamText: stream.text,
      }),
    },
  }
}

// ─── Reachability: a connection, zero bytes, and a close ────────────────────

export interface SkycutProbeResult {
  ok: boolean
  /* Milliseconds to the TCP handshake. Not a latency measurement worth quoting,
     just enough to tell "answered at once" from "answered eventually". */
  ms: number
  refusals: SkycutEngineRefusal[]
  /* 🔴 Says what a success here does and does not mean. Rendered as-is. */
  message: string
}

/**
 * Is anything listening at that address — asked exactly the way the live test
 * asked it: open a TCP connection, SEND ZERO BYTES, close it again.
 *
 * Nothing moves. No `IN;`, no `PA;`, nothing at all is written, which is why
 * this is safe to offer as a button and safe to press with a knife fitted and a
 * sheet loaded. It is deliberately a separate action from sending, so the tab
 * can say "reachable" before the send is armed.
 *
 * 🔴 WHAT IT CANNOT TELL YOU. A successful connection proves a TCP socket was
 * accepted on that port. It does NOT prove the thing that accepted it is a
 * cutter, or the right cutter, or that it is loaded, or that it is ready. The
 * machine never answers, so there is nothing further to ask it.
 */
export function probeMachine(machine: SkycutMachineRecord): Promise<SkycutProbeResult> {
  /* 🔴 THIS OPENS A SOCKET, SO A CABLE CARD HAS NO BUSINESS IN IT. `validateAddress` now returns
     early for a cable card without ever looking at the host — correctly, since it has none — so
     without this guard the code below would dial an EMPTY address and report a network fault
     about a machine that is wired to the bench. */
  if (machine.transport === 'cable') {
    return Promise.resolve({
      ok: false,
      ms: 0,
      refusals: [refuse('cableHasNoAddress', `${machine.label} is on a cable, not on the network`)],
      message: `${machine.label} is connected by cable. There is no address to try. Use "See what is plugged in" instead.`,
    })
  }
  const addressRefusals = validateAddress(machine)
  if (addressRefusals.length > 0) {
    return Promise.resolve({
      ok: false,
      ms: 0,
      refusals: addressRefusals,
      message: 'Cannot try this machine card: its address is not usable.',
    })
  }

  return new Promise<SkycutProbeResult>((resolve) => {
    const started = Date.now()
    let settled = false
    const socket = createConnection({ host: machine.host.trim(), port: machine.port })

    const finish = (r: SkycutProbeResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.removeAllListeners()
      socket.destroy()
      resolve(r)
    }

    const timer = setTimeout(() => {
      finish({
        ok: false,
        ms: Date.now() - started,
        refusals: [refuse('connectTimeout', `${machine.host}:${machine.port} after ${machine.connectTimeoutMs} ms`)],
        message: `No answer from ${machine.host}:${machine.port}. Nothing was sent.`,
      })
    }, machine.connectTimeoutMs)

    socket.on('connect', () => {
      const ms = Date.now() - started
      /* ZERO BYTES. `end()` with no argument sends FIN and writes nothing. */
      socket.end()
      finish({
        ok: true,
        ms,
        refusals: [],
        message:
          `${machine.host}:${machine.port} accepted a connection in ${ms} ms. ` +
          'Nothing was sent and nothing moved. This machine never reports back, ' +
          'so this says the address answers - not that it is ready to cut.',
      })
    })

    socket.on('error', (e) => {
      finish({
        ok: false,
        ms: Date.now() - started,
        refusals: [refuse('connectFailed', e.message)],
        message: `Could not reach ${machine.host}:${machine.port}: ${e.message}. Nothing was sent.`,
      })
    })
  })
}

// ─── Is the line good enough to carry a whole job? ──────────────────────────

export interface SkycutLineCheck {
  /* How many times we tried to open a connection, and how many opened. */
  attempts: number
  opened: number
  /* Milliseconds to the handshake, one entry per attempt THAT OPENED, in order.
     An attempt that timed out contributes nothing here and one to `attempts`. */
  openMs: number[]
  /* What became of a freshly opened connection, written to with nothing at all,
     that was held rather than closed.
       survived     — it opened, and was still up when the hold window ended.
                      The good case, and the ONLY one that may be described to
                      the operator as having stayed up.
       closedByPeer — it opened, then the far end closed it cleanly. 🔴 NOT A
                      FAULT and it must never veto a job: a machine, a bridge or
                      a firewall is entitled to drop an idle socket with nothing
                      on it, and plenty do. His own D60 held 15 s on 30/12, so
                      this is not the ordinary case here — but a build that
                      refuses every job the day the far end changes its mind
                      about idle sockets is a build that stops the shop.
       neverOpened  — 🔴 THE WINDOW EXPIRED WITH NO HANDSHAKE AT ALL. This is a
                      fault, and it is the one this whole check exists to catch:
                      a connection that hangs in SYN_SENT is exactly what a
                      congested 2.4 GHz link produces. The first version of this
                      code scored it as `survived` — the timer fired the GOOD
                      outcome unconditionally — so the hold phase was incapable
                      of ever failing on the symptom it was written for, and the
                      message told the operator a connection "stayed up for 4s"
                      when none had ever been established. Four independent
                      reviewers found it before it shipped; nobody found it by
                      running the code, because the fake machine in the loopback
                      test always answers at once.
       failed       — it errored or was reset. That IS the line. */
  heldSurvived: boolean
  heldOutcome: 'survived' | 'closedByPeer' | 'neverOpened' | 'failed'
  /* 🔴 REAL UPTIME — measured from the HANDSHAKE, not from before the socket was
     created, so "stayed up for Ns" is seconds the connection actually existed.
     0 when it never opened. */
  heldMs: number
  /* How long the held connection took to open; null if it never did. */
  heldOpenMs: number | null
  verdict: 'healthy' | 'shaky' | 'dead'
  /* The operator pressed stop while the check was running. Nothing reached a
     conclusion and, as always here, nothing was sent. */
  stopped: boolean
  /* Operator-facing, already in plain words, rendered as-is. */
  message: string
  refusals: SkycutEngineRefusal[]
}

/* How the check is run. Deliberately NOT taken from the machine card: the card's
   `connectTimeoutMs` is how patient the real send should be, which after
   30/12/2026 is 20 s — far too long to repeat four times while an operator
   waits for a verdict. These are the measuring instrument's own settings. */
const LINE_CHECK = {
  attempts: 4,
  /* Per attempt. 🔴 THIS IS DELIBERATELY SHORTER THAN THE SEND'S OWN 20 s, and
     the gap is not an oversight. A link whose opens run past 6 s is not fit to
     carry a job — the 629 stream needed ~13 s on the wire, and a line that slow
     dies partway — so abandoning the attempt is right. What must NOT happen is
     calling that silence "the machine is off", which is the very misdiagnosis
     the 20 s was raised to end. So the all-timed-out branch below reports a slow
     link as SHAKY, names congestion as a cause, and leaves the owner his
     override; `dead` is reserved for a socket that actively refused. */
  attemptTimeoutMs: 6000,
  /* A fresh connection is then held open, with ZERO bytes written, to see
     whether it survives. The 629 job needed roughly 13 s on the wire; 4 s is a
     cheap sample of the same question and does not make the operator wait. */
  holdMs: 4000,
  /* The bar for "healthy". A sound link to this machine opened in 9-17 ms on
     21/12 and again on 30/12 once the interferers were off. One second is two
     orders of magnitude slower than that and still an order of magnitude faster
     than any of the failures — a deliberately wide empty gap, so this threshold
     does not need re-tuning every time the shop changes. */
  healthyOpenMs: 1000,
  /* How often the hold looks to see whether the operator pressed stop. */
  stopPollMs: 200,
} as const

/* 🔴 WHAT THE OPERATOR CAN ACTUALLY DO ABOUT IT. Appended to every refusal about
   line quality, because a refusal that does not say what to try next is half a
   message. The band is not a guess: the D60's radio is 2.4 GHz only, stated in
   as many words in the manufacturer's own appendix, and the two devices that
   broke it on 30/12 were Bluetooth headphones and a media player. */
const LINE_REMEDY =
  ' The cutter talks on 2.4 GHz only, so anything else on that band crowds it — ' +
  'Bluetooth headphones, a media player, a phone. Switch those off, or move them ' +
  'away from the machine, then press again.'

/**
 * Measure the line BEFORE a job goes down it, writing not one byte.
 *
 * 🔴 WHY THIS EXISTS, AND IT IS NOT A HYPOTHETICAL. On 30/12/2026 two jobs were
 * started down a link that was losing most of its packets. Both died partway.
 * Each left printed vinyl half cut on the bed and the machine frozen holding
 * half a stream — and because this machine never answers, nothing in PressKit
 * knew. The operator, reasonably, resent into the frozen machine.
 *
 * Everything this does was done by hand that evening, with a socket and a
 * stopwatch, and it told the truth every time. So it is a measurement, not a
 * guess: open a connection several times, time each handshake, then hold one
 * open and see whether it survives. Zero bytes throughout — `end()` with no
 * argument sends FIN and writes nothing, `destroy()` writes nothing — so this
 * is safe with a knife fitted and a sheet loaded, exactly like `probeMachine`.
 *
 * `shouldStop` and `onSocket` are how "Stop sending" bites DURING the
 * measurement rather than after it: the caller hands over the live socket so a
 * stop can destroy it, and the hold polls the flag.
 *
 * 🔴 WHAT IT STILL CANNOT TELL YOU. The same limit as `probeMachine`: a healthy
 * line proves the path is sound, never that the thing on the far end is a
 * cutter, or loaded, or ready. And a line that is healthy now can rot one
 * second later — this lowers the odds of a ruined sheet, it does not abolish
 * them. Say so in the UI; do not let it read as a guarantee.
 */
export async function checkLine(
  machine: SkycutMachineRecord,
  opts?: { shouldStop?: () => boolean; onSocket?: (s: Socket | null) => void },
): Promise<SkycutLineCheck> {
  const shouldStop = opts?.shouldStop ?? ((): boolean => false)
  const onSocket = opts?.onSocket ?? ((): void => {})

  /* 🔴 THIS OPENS A SOCKET, SO A CABLE CARD HAS NO BUSINESS IN IT. `validateAddress` now returns
     early for a cable card without ever looking at the host — correctly, since it has none — so
     without this guard the code below would dial an EMPTY address and report a network fault
     about a machine that is wired to the bench. */
  if (machine.transport === 'cable') {
    return {
      attempts: 0, opened: 0, openMs: [],
      heldSurvived: false, heldOutcome: 'neverOpened', heldMs: 0, heldOpenMs: null,
      verdict: 'dead',
      stopped: false,
      refusals: [refuse('cableHasNoAddress', `${machine.label} is on a cable; there is no line to measure`)],
      message: `${machine.label} is connected by cable, not by network, so there is no line to test. Nothing was sent.`,
    }
  }
  const addressRefusals = validateAddress(machine)
  if (addressRefusals.length > 0) {
    return {
      attempts: 0,
      opened: 0,
      openMs: [],
      heldSurvived: false,
      heldOutcome: 'neverOpened',
      heldMs: 0,
      heldOpenMs: null,
      verdict: 'dead',
      stopped: false,
      message: 'Cannot test the line: this machine card has no usable address.',
      refusals: addressRefusals,
    }
  }

  const where = `${machine.host.trim()}:${machine.port}`
  const seconds = (ms: number): string => `${Math.round(ms / 100) / 10}`

  /* One attempt: open, time the handshake, close at once having written nothing.
     🔴 IT REPORTS WHY IT FAILED, not just that it did. "Nothing answered in
     time" and "the far end refused the connection" are different faults and send
     the operator to different places — and a whole evening on 30/12/2026 went
     into chasing a machine that the app said could not be reached when it was
     there and answering. A wrong label costs hours. */
  const attempt = (): Promise<{ ms: number | null; error: string | null }> =>
    new Promise<{ ms: number | null; error: string | null }>((resolve) => {
      const started = Date.now()
      let settled = false
      const s = createConnection({ host: machine.host.trim(), port: machine.port })
      onSocket(s)
      const done = (ms: number | null, error: string | null): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        s.removeAllListeners()
        s.destroy()
        onSocket(null)
        resolve({ ms, error })
      }
      /* No error and no time: it simply never answered. */
      const timer = setTimeout(() => done(null, null), LINE_CHECK.attemptTimeoutMs)
      s.on('connect', () => {
        const ms = Date.now() - started
        s.end() /* ZERO BYTES. */
        done(ms, null)
      })
      s.on('error', (e) => done(null, e.message))
      /* A stop destroys the socket from outside; `destroy()` emits 'close', not
         'error', so without this the measurement would sit out its 6 s timer
         with the operator watching a button that looked ignored. */
      s.on('close', () => done(null, null))
    })

  const stoppedResult = (attemptsSoFar: number, opened: number[]): SkycutLineCheck => ({
    attempts: attemptsSoFar,
    opened: opened.length,
    openMs: opened,
    heldSurvived: false,
    heldOutcome: 'neverOpened',
    heldMs: 0,
    heldOpenMs: null,
    verdict: 'shaky',
    stopped: true,
    message: 'Stopped while the line was being tested. Nothing was sent.',
    refusals: [refuse('stoppedByOperator', 'during the line check')],
  })

  const openMs: number[] = []
  let lastError: string | null = null
  let attempts = 0
  for (let i = 0; i < LINE_CHECK.attempts; i++) {
    if (shouldStop()) return stoppedResult(attempts, openMs)
    attempts++
    const { ms, error } = await attempt()
    if (error !== null) lastError = error
    if (ms !== null) openMs.push(ms)
    /* Short circuit on a line that is plainly not answering. Four six-second
       timeouts is twenty-four seconds of an operator watching nothing; two is
       enough to hand the machine back. */
    if (openMs.length === 0 && attempts >= 2) break
  }
  if (shouldStop()) return stoppedResult(attempts, openMs)

  if (openMs.length === 0) {
    /* 🔴 THE CODE AND THE WORDS FOLLOW THE FAULT, and these two are NOT the same
       fault. A socket that actively refused or could not be routed is a
       confident diagnosis — something answered "no", or nothing is at that
       address — so it is `dead`, and PressCal offers no way past it because
       there is nothing to get past. Silence is not a diagnosis: the machine may
       be off, or it may be sitting there answering too slowly to catch inside
       six seconds, and on this link that is a real state with a real cause. So
       silence is SHAKY — refused, because a job down it would die, but refused
       with congestion named and the owner's override intact. */
    const activeFailure = lastError !== null
    return {
      attempts,
      opened: 0,
      openMs: [],
      heldSurvived: false,
      heldOutcome: 'neverOpened',
      heldMs: 0,
      heldOpenMs: null,
      verdict: activeFailure ? 'dead' : 'shaky',
      stopped: false,
      message: activeFailure
        ? `${where} would not accept a connection in ${attempts} tries (${lastError}). ` +
          'Nothing was sent. Either the machine is off, or nothing is at that address any more.'
        : `Nothing answered at ${where} inside ${LINE_CHECK.attemptTimeoutMs / 1000} seconds a try, ` +
          `${attempts} tries. Nothing was sent. Either the machine is off, or it is there and the ` +
          'link to it is too slow to answer in time — and a job sent down a link that slow would ' +
          'die partway and leave the material half cut.' +
          LINE_REMEDY,
      refusals: [
        activeFailure
          ? refuse('connectFailed', `${where}, ${attempts} attempts: ${lastError}`)
          : refuse('lineUnreliable', `${where}: 0/${attempts} opened inside ${LINE_CHECK.attemptTimeoutMs} ms, no socket error`),
      ],
    }
  }

  /* ── Does a connection survive being held? ── */
  type HoldOutcome = SkycutLineCheck['heldOutcome'] | 'stopped'
  const held = await new Promise<{ outcome: HoldOutcome; ms: number; openMs: number | null }>((resolve) => {
    const started = Date.now()
    let settled = false
    let errored = false
    /* 🔴 THE FLAG THE FIRST VERSION DID NOT HAVE. Without it the window timer
       fired `survived` for a socket still stuck in SYN_SENT. */
    let connectedAt: number | null = null
    const s = createConnection({ host: machine.host.trim(), port: machine.port })
    onSocket(s)
    const done = (outcome: HoldOutcome): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearInterval(ticker)
      s.removeAllListeners()
      s.destroy()
      onSocket(null)
      resolve({
        outcome,
        /* Uptime, from the handshake. Never from before the socket existed. */
        ms: connectedAt === null ? 0 : Date.now() - connectedAt,
        openMs: connectedAt === null ? null : connectedAt - started,
      })
    }
    /* The window expiring is the GOOD outcome only if a handshake ever happened. */
    const timer = setTimeout(
      () => done(connectedAt === null ? 'neverOpened' : 'survived'),
      LINE_CHECK.holdMs,
    )
    const ticker = setInterval(() => {
      if (shouldStop()) done('stopped')
    }, LINE_CHECK.stopPollMs)
    s.on('connect', () => {
      connectedAt = Date.now()
      /* Held open deliberately. Nothing is written, nothing is read, and the
         timer above is what ends it. */
    })
    /* Node fires 'close' after an error too, so the flag is what tells a clean
       close from a reset — and only the reset counts. A close before any
       handshake is not "the peer closed it", it is "it never opened". */
    s.on('error', () => {
      errored = true
      done('failed')
    })
    s.on('close', () =>
      done(errored ? 'failed' : connectedAt === null ? 'neverOpened' : 'closedByPeer'),
    )
  })

  if (held.outcome === 'stopped') return stoppedResult(attempts, openMs)

  const slowest = Math.max(...openMs)
  const allOpened = openMs.length === attempts
  const fastEnough = slowest <= LINE_CHECK.healthyOpenMs
  /* Only a hold that OPENED counts as evidence the line is sound. A clean close
     by the far end is its own business; a reset, or a handshake that never
     completed, is the line. */
  const holdOk = held.outcome === 'survived' || held.outcome === 'closedByPeer'
  const verdict: SkycutLineCheck['verdict'] = allOpened && fastEnough && holdOk ? 'healthy' : 'shaky'

  const timings = openMs.map((m) => `${m} ms`).join(', ')
  const dropped = attempts - openMs.length

  /* 🔴 THE MESSAGE IS BUILT FROM THE FAULT THAT ACTUALLY FIRED, not from a row of
     optional clauses. The first version emitted "The ones that did took 1100 ms."
     with its antecedent sentence suppressed, which is the commonest case of all
     and read as a non sequitur to the one person who has to act on it. */
  const faultLine = (): string => {
    if (dropped > 0) {
      return `${dropped} of ${attempts} connections never opened; the ones that did took ${timings}. `
    }
    if (!fastEnough) {
      return (
        `All ${attempts} connections opened, but slowly — ${timings}, ` +
        'against about 15 ms on a sound link. '
      )
    }
    /* Only the hold failed. */
    return (
      `All ${attempts} connections opened quickly (${timings}), but one held open ` +
      (held.outcome === 'neverOpened'
        ? `never finished opening inside ${seconds(LINE_CHECK.holdMs)} seconds. `
        : `failed after ${seconds(held.ms)} seconds. `)
    )
  }

  const message =
    verdict === 'healthy'
      ? `The line to ${where} looks sound: all ${attempts} connections opened (${timings})` +
        (held.outcome === 'survived'
          ? ` and one stayed up for ${seconds(held.ms)} seconds. `
          : `. A held connection was closed by the machine after ${seconds(held.ms)} seconds, ` +
            'which is its own business and says nothing about the line. ') +
        'Nothing was sent. This machine never reports back, so this says the path is ' +
        'good — not that the machine is loaded or ready.'
      : `The line to ${where} is not reliable right now. ` +
        faultLine() +
        'A job sent down this would very likely die partway and leave the material ' +
        'half cut with the machine holding half a stream. Nothing was sent.' +
        LINE_REMEDY

  return {
    attempts,
    opened: openMs.length,
    openMs,
    heldSurvived: held.outcome === 'survived',
    heldOutcome: held.outcome,
    heldMs: held.ms,
    heldOpenMs: held.openMs,
    verdict,
    stopped: false,
    message,
    refusals:
      verdict === 'healthy'
        ? []
        : [
            refuse(
              'lineUnreliable',
              `${where}: ${openMs.length}/${attempts} opened, slowest ${slowest} ms, ` +
                `hold ${held.outcome}` +
                (held.outcome === 'neverOpened' ? '' : ` after ${held.ms} ms up`),
            ),
          ],
  }
}

// ─── Sending: one connection per job, chunked, paced, never listened to ─────

export interface SkycutProgress {
  sendId: string
  /* Every phase name is about SENDING. There is deliberately no 'cut', no
     'finished' and no 'complete'. */
  /* 'checking' is the line measurement, BEFORE anything is sent. It is its own
     phase and not a flavour of 'connecting' because the screen must not put the
     headline "Sending to the cutter" over a moment when nothing has been sent
     and no socket to the machine is even open. */
  phase: 'checking' | 'connecting' | 'sending' | 'closing' | 'sent' | 'stopped' | 'failed'
  chunksSent: number
  chunkTotal: number
  bytesSent: number
  byteTotal: number
  elapsedMs: number
  message: string
}

export type SkycutProgressSink = (p: SkycutProgress) => void

export interface SkycutSendResult {
  ok: boolean
  sendId: string
  chunksSent: number
  chunkTotal: number
  bytesSent: number
  byteTotal: number
  elapsedMs: number
  /* True when the operator pressed "Stop sending". The remainder never left, and
     whatever did leave is sitting in the machine. */
  stopped: boolean
  refusals: SkycutEngineRefusal[]
  /* 🔴 NEVER "cut", NEVER "done". See the header. */
  message: string
}

interface ActiveSend {
  sendId: string
  machineId: string
  socket: Socket | null
  /* 🔴 THE STOP MUST REACH WHICHEVER ROAD IS OPEN. `socket` is the network one and is also what
     the line check hands over mid-measurement; `wire` is whatever the job is actually streaming
     down. On a cable there is no socket to destroy, and a Stop button that works on Wi-Fi and
     does nothing on the cable is worse than no button: the operator presses it and believes the
     machine has been told. */
  wire: SkycutWire | null
  stopped: boolean
  /* 🔴 WHICH IT IS CHANGES WHAT IS TRUE. During 'checking' the machine is
     receiving nothing, no job socket is even open, and the guard below must not
     tell a second operator that it "is already receiving a job" — on 30/12 the
     one thing that cost material was believing the machine held something it
     did not, so this app does not invent that state anywhere. */
  phase: 'checking' | 'streaming'
  /* Resolves the current inter-chunk pause early, so "Stop sending" takes effect
     within milliseconds instead of waiting out a 450 ms gap. */
  wake: (() => void) | null
  /* 🔴 TRUE WHILE A CHUNK IS ACTUALLY IN THE WIRE, and it exists so that Stop can tell the truth.
     On the network a stop destroys the socket and the write in flight fails at once. On a cable
     there is nothing to destroy: the thread is inside a Windows call, the queued 'close' cannot
     even be read until it returns, and the loop stays parked on its `await`. Without this flag
     Stop answered "done" while the screen went on counting chunks up — the operator pressing a
     button and being told it worked, which this app treats as worse than no button. */
  writing: boolean
  /* The progress sink, so a stop can say so THE MOMENT it is pressed rather than whenever the
     wire gets around to returning. */
  report: ((phase: SkycutProgress['phase'], message: string) => void) | null
  /* Which physical cutter this send has in its hands, when the road is the cable. Empty on the
     network. See the collision guard below for why the card's id is not enough. */
  cableSerial: string
}

/* Keyed by sendId, with one send per machine enforced below. */
const activeSends = new Map<string, ActiveSend>()
let sendCounter = 0

/**
 * 🔴 WHAT "STOP SENDING" IS, AND WHAT IT HONESTLY IS NOT.
 *
 * It closes the socket. The chunks that have not been written yet never leave
 * PressKit — that is the whole of it, and it is real: on a long job most of the
 * stream is still here when the operator reacts.
 *
 * IT DOES NOT STOP THE MACHINE. Whatever already went down the wire is in the
 * machine's own buffer, and the machine will finish executing it — possibly
 * seconds after the socket is gone. It cannot be recalled, because the machine
 * never answers and there is no command in the proven set that says "discard".
 * A stopped send therefore leaves the machine holding PART of a stream: the head
 * will complete the contours it has and then simply stop, with no end `@;`.
 *
 * This is NOT a cancellation mechanism, and PressKit deliberately has none
 * anywhere. The owner's own words, 07/10/2026: «πάντως ούτε το SignMaster είχε
 * ακύρωση. Την ακύρωση την έκανα πάντα από το μηχάνημα.» Stopping the MACHINE is
 * done at the machine, and the screen must say so next to this button.
 */
/**
 * "Stop sending" — and an honest answer about what that could actually do.
 *
 * 🔴 `inFlight` IS THE WHOLE POINT OF THE RETURN VALUE. On the network a stop lands instantly:
 * the socket is destroyed and the chunk in flight fails. On a cable a chunk already handed to
 * Windows cannot be recalled by anything in this process, so the stop is REGISTERED and obeyed
 * at the next chunk boundary — up to CABLE_WRITE_TIMEOUT_MS later in the worst case. Reporting
 * that as a plain success, with the screen still counting chunks upward, is a button that lies.
 */
export function stopSending(sendId: string): { ok: boolean; refusals: SkycutEngineRefusal[]; inFlight: boolean } {
  const send = activeSends.get(sendId)
  if (!send) return { ok: false, refusals: [refuse('sendNotFound', sendId)], inFlight: false }
  send.stopped = true
  send.wake?.()
  send.socket?.destroy()
  /* 🔴 TEARING THE CABLE DOWN HERE IS WHAT **CREATED** THE LEAK, so it is not done any more.
     Review traced it: `destroy()` asks the worker to close, with a 3 s budget, through the same
     machinery whose timeout KILLS the thread. On a stop the thread is by definition parked inside
     `WriteFile`, so the queued close cannot even be READ until that call returns, the 3 s timer
     always fires, and the session kills a thread that is holding the device. Pressing Stop did
     not merely fail to release the cutter — it manufactured the held handle, on a path where
     doing nothing at all would have closed it cleanly: the send loop breaks at the next chunk
     boundary and closes the wire itself, with the thread idle and the close taking milliseconds.
     On a socket destroying IS the right move: the write in flight fails at once and the handle
     goes with it. */
  if (!send.socket && send.wire?.tearDownIsUnsafe() === false) send.wire.destroy()
  /* A socket write dies with the socket, so only a cable can still be mid-chunk here. */
  const inFlight = send.writing && send.socket === null
  if (inFlight) {
    send.report?.('sending',
      'Stop registered. The chunk already handed to the machine cannot be recalled, so it finishes ' +
      'first - no further chunks will be sent. Stop the machine at the machine if it must halt now.')
  }
  return { ok: true, refusals: [], inFlight }
}

/* A pause that "Stop sending" can cut short. */
function pause(send: ActiveSend, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      send.wake = null
      resolve()
    }, ms)
    send.wake = () => {
      clearTimeout(timer)
      send.wake = null
      resolve()
    }
  })
}

/* One chunk to the kernel, with a deadline.
 *
 * 🔴 THIS IS NOT A WAIT FOR A REPLY. The callback fires when the bytes have been
 * flushed out of Node's buffer, which is the only acknowledgement that exists in
 * this protocol. The machine itself says nothing, and silence here is NEVER
 * treated as failure — only a write that cannot be flushed at all, or a socket
 * error, fails. */
/* 🔴 THE ONE SEAM. The send loop below writes to a `SkycutWire` and knows nothing about which
   road it is — socket or cable. That is deliberate and it is the whole design: a second send loop
   for the cable would be a second place for the percentage, the stop, the pacing and the
   partial-send wording to drift, and those are exactly the parts that cost a run when they are
   wrong. A new transport implements two methods; nothing below this line changes. */
function wireFromSocket(socket: Socket, where: string): SkycutWire {
  return {
    label: where,
    write: (bytes, timeoutMs) => writeChunk(socket, bytes, timeoutMs),
    destroy: () => { socket.destroy() },
    /* A destroyed socket is gone. Only a cable can leave something behind. */
    deviceMayBeHeld: () => false,
    /* And a socket is always safe to tear down: the write in flight fails at once. */
    tearDownIsUnsafe: () => false,
  }
}

function writeChunk(socket: Socket, bytes: Uint8Array, timeoutMs: number): Promise<SkycutEngineRefusal | null> {
  return new Promise((resolve) => {
    let settled = false
    const done = (r: SkycutEngineRefusal | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(r)
    }
    const timer = setTimeout(() => done(refuse('writeTimeout', `${bytes.length} bytes after ${timeoutMs} ms`)), timeoutMs)
    socket.write(bytes, (err) => {
      if (err) done(refuse('writeFailed', err.message))
      else done(null)
    })
  })
}

/**
 * The stream out, one TCP connection for the whole job, at the machine's own
 * pace. Writes the protocol's chunks VERBATIM and appends nothing of its own —
 * which is how safety rule 1 survives this layer: there is no place in this
 * function where a command is composed.
 *
 * 🔴 NEVER WAITS FOR A REPLY, NEVER TREATS SILENCE AS FAILURE. Anything that
 * does arrive on the socket is counted and reported as a curiosity, because this
 * machine family has never been observed to send a byte and a future one that
 * does is worth knowing about — but no decision anywhere depends on it.
 *
 * 🔴 NEVER REPORTS SUCCESS AS PROOF THE JOB WAS CUT. The returned message says
 * the bytes left. That is the only fact in evidence.
 */
export async function sendStreamToMachine(args: {
  machine: SkycutMachineRecord
  chunks: SkycutChunk[]
  byteTotal: number
  footprintLine: string
  /* 🔴 DECLARED BY THE CALLER FROM THE MODE TABLE, never recomputed here as
     `mode !== 'travelOnly'`. It decides one thing only: whether a cut-off
     partway may be described as having left material part cut. In a head-up run
     nothing on the bed was touched, and saying otherwise would send the
     operator to inspect a sheet that is fine. */
  headDown: boolean
  onProgress?: SkycutProgressSink
  /* Measure the line before sending, and refuse a bad one. Default — and the
     only value anything should normally pass — is 'require'.
     🔴 'skip' EXISTS BECAUSE THE OWNER IS THE OWNER. He said it himself on
     30/12/2026, about a line this check would refuse: "put the cheapest sheet
     on and accept the risk". That is a legitimate call and it is his to make,
     so the UI offers it as a second, deliberate press AFTER the refusal has
     named the numbers. It must never be the default, never be remembered, and
     never be reached without the operator having read what is wrong. */
  lineCheck?: 'require' | 'skip'
}): Promise<SkycutSendResult> {
  const { machine, chunks, byteTotal } = args
  const chunkTotal = chunks.length
  const sendId = `skycut-${Date.now()}-${++sendCounter}`
  const started = Date.now()

  const base = {
    sendId,
    chunkTotal,
    byteTotal,
    chunksSent: 0,
    bytesSent: 0,
  }

  /* One stream per machine. A second send into the same machine while the first
     is still going interleaves two coordinate streams into one buffer.

     🔴 AND ON A CABLE THE KEY IS THE DEVICE, NOT THE CARD. `machine.id` names a CARD: a job that
     came from a cut file carries the synthetic `file:d24@cable:SKYCUT_B9FA`, while the same
     physical cutter picked by hand in the plotter tab carries the stored card's id. Two different
     ids, one machine — and the worker cannot catch it either, because after the no-respawn fix
     each session owns its own thread and its own `handle`, so `cableAlreadyOpen` can no longer
     fire between them. The device is opened with shared access, so Windows will not refuse the
     second open. Nothing but this line stands between two jobs and one buffer. */
  const sameDevice = (s: ActiveSend): boolean =>
    s.machineId === machine.id
    || (machine.transport === 'cable' && s.cableSerial !== '' && s.cableSerial === machine.cableSerial.trim())
  for (const s of activeSends.values()) {
    if (sameDevice(s)) {
      return {
        ...base,
        ok: false,
        elapsedMs: 0,
        stopped: false,
        refusals: [refuse('sendAlreadyRunning', s.sendId)],
        message:
          s.phase === 'streaming'
            ? `${machine.label} is already receiving a job. Nothing was sent.`
            : `A job for ${machine.label} is already being prepared — its line is being tested ` +
              'right now and nothing has reached the machine yet. Nothing was sent.',
      }
    }
  }

  const addressRefusals = validateAddress(machine)
  if (addressRefusals.length > 0) {
    return {
      ...base,
      ok: false,
      elapsedMs: 0,
      stopped: false,
      refusals: addressRefusals,
      message: 'Cannot send: this machine card has no usable address. Nothing was sent.',
    }
  }

  const send: ActiveSend = {
    sendId, machineId: machine.id, socket: null, wire: null,
    stopped: false, wake: null, phase: 'checking', writing: false, report: null,
    cableSerial: machine.transport === 'cable' ? machine.cableSerial.trim() : '',
  }
  activeSends.set(sendId, send)

  let chunksSent = 0
  let bytesSent = 0
  let unexpectedBytesIn = 0

  /* Handed over so `stopSending` can speak the instant it is pressed, instead of whenever the
     wire gets around to returning — which on a cable can be a minute. */
  send.report = (phase, message) => { report(phase, message) }
  const report = (phase: SkycutProgress['phase'], message: string): void => {
    args.onProgress?.({
      sendId,
      phase,
      chunksSent,
      chunkTotal,
      bytesSent,
      byteTotal,
      elapsedMs: Date.now() - started,
      message,
    })
  }

  const outcome = (over: Partial<SkycutSendResult> & { ok: boolean; message: string }): SkycutSendResult => ({
    sendId,
    chunksSent,
    chunkTotal,
    bytesSent,
    byteTotal,
    elapsedMs: Date.now() - started,
    stopped: send.stopped,
    refusals: [],
    ...over,
  })

  try {
    /* ── The line, before the job ── */
    /* Runs first, writes nothing, and is the one thing standing between a sick
       link and a half-cut sheet. See `checkLine` for the evening that put it
       here. */
    /* 🔴 THE LINE CHECK IS A MEASUREMENT OF A NETWORK, AND ONLY OF A NETWORK. It opens TCP
       connections and times them; on a cable there is no line to be sick, no router to have
       drifted, and nothing it measures exists. Running it there would refuse a perfectly good
       machine for a fault it cannot have. The cable's own pre-flight is the open itself, below:
       either the named serial is there and the device opens, or it is refused by name before a
       byte is composed. */
    if (machine.transport === 'network' && args.lineCheck !== 'skip') {
      report('checking', `Testing the line to ${machine.host}:${machine.port}. Nothing has been sent.`)
      /* 🔴 THE STOP HAS TO BITE HERE TOO. `stopSending` destroys `send.socket`;
         handing the measurement's live socket over is what makes that work
         during the check instead of ten seconds after it, which is how long an
         operator would otherwise watch a button that looked ignored. */
      const line = await checkLine(machine, {
        shouldStop: () => send.stopped,
        onSocket: (sock) => {
          send.socket = sock
        },
      })
      send.socket = null

      if (send.stopped || line.stopped) {
        report('stopped', 'Stopped while the line was being tested. Nothing was sent.')
        return outcome({
          ok: false,
          refusals: [refuse('stoppedByOperator')],
          message: 'Stopped while the line was being tested. Nothing reached the machine.',
        })
      }

      if (line.verdict !== 'healthy') {
        report('failed', 'The line is not good enough to send. Nothing was sent.')
        return outcome({
          ok: false,
          refusals: line.refusals,
          message: line.message,
        })
      }

      report('connecting', `${line.message} Opening the connection. ${args.footprintLine}`)
    } else if (machine.transport === 'cable') {
      report('connecting', `Opening the cable to ${machine.cableSerial}. ${args.footprintLine}`)
    } else {
      report(
        'connecting',
        `Opening ${machine.host}:${machine.port} WITHOUT testing the line first. ${args.footprintLine}`,
      )
    }

    /* 🔴 THE WIRE CLOCK STARTS HERE, not at the top of the function. Everything
       the operator is told about how long the stream took must be about the
       stream: with the pre-flight folded in, a 5 s stream was reported as "over
       9s", which is a number nobody can reconcile with the machine in front of
       them. `elapsedMs` is the whole call, as it always was. */
    const wireStarted = Date.now()

    /* ── Open the road ── */
    /* 🔴 NAMED ONCE, USED EVERYWHERE BELOW. Every sentence an operator reads about this send says
       WHERE it was going, and on a cable "192.168.1.251" would be a fabrication. */
    const where = machine.transport === 'cable' ? `the cable to ${machine.cableSerial}` : `${machine.host}:${machine.port}`

    let wire: SkycutWire
    /* Null on a cable, and every socket-only courtesy below is guarded on it rather than faked. */
    let sock: Socket | null = null
    /* Socket-only, and that is why it is declared out here: the closing message reads it whichever
       road was taken, and on a cable it stays null rather than being invented. */
    let socketError: string | null = null

    if (machine.transport === 'cable') {
      const cable = await openCable({ serial: machine.cableSerial.trim(), openTimeoutMs: machine.connectTimeoutMs })
      if (!cable.ok) {
        report('failed', `Could not open ${where}. Nothing was sent.`)
        return outcome({
          ok: false,
          refusals: [cable.refusal],
          /* 🔴 "Nothing was sent" IS TRUE ABOUT THE BYTES AND SILENT ABOUT THE HANDLE. The open
             can give up a moment AFTER Windows handed us the device, so this branch has to be
             able to say so — it was the one failure path where the flag existed and could not
             be reached. */
          message: `Could not open ${where}: ${cable.refusal.detail ?? cable.refusal.code}. Nothing was sent.`
            + (cable.deviceMayBeHeld ? CABLE_HELD_REMEDY : ''),
        })
      }
      wire = cable.wire
    } else {
      const opened = await new Promise<{ ok: true; socket: Socket } | { ok: false; refusal: SkycutEngineRefusal }>(
        (resolve) => {
          const s = createConnection({ host: machine.host.trim(), port: machine.port })
          let settled = false
          const timer = setTimeout(() => {
            if (settled) return
            settled = true
            s.removeAllListeners()
            s.destroy()
            resolve({
              ok: false,
              refusal: refuse('connectTimeout', `${machine.host}:${machine.port} after ${machine.connectTimeoutMs} ms`),
            })
          }, machine.connectTimeoutMs)
          s.on('connect', () => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            /* The connect-time listeners go, so the write loop's own `error`
               handler is the only one left. */
            s.removeAllListeners('error')
            resolve({ ok: true, socket: s })
          })
          s.on('error', (e) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            s.destroy()
            resolve({ ok: false, refusal: refuse('connectFailed', e.message) })
          })
        },
      )

      if (!opened.ok) {
        report('failed', `Could not reach ${where}. Nothing was sent.`)
        return outcome({
          ok: false,
          refusals: [opened.refusal],
          message: `Could not reach ${where}: ${opened.refusal.detail ?? opened.refusal.code}. Nothing was sent.`,
        })
      }

      sock = opened.socket
      send.socket = sock

      /* 🔴 The machine never speaks. We listen only so that a future machine that
         does is noticed rather than silently discarded — and no branch below reads
         this count to decide anything. Nagle off: the chunks ARE the pacing, and
         the kernel must not re-group them. */
      sock.on('data', (buf) => {
        unexpectedBytesIn += buf.length
      })
      sock.setNoDelay(true)
      /* An error after the handshake must not become an unhandled event; the write
         loop finds out from its own write callback. */
      sock.on('error', (e) => {
        socketError = e.message
      })
      wire = wireFromSocket(sock, where)
    }

    /* 🔴 THE STOP MUST REACH WHATEVER IS OPEN, and it is handed over the moment it exists rather
       than at the first chunk: a job is stoppable from the instant there is something to stop. */
    send.wire = wire
    /* From here a second send really would interleave two streams. */
    send.phase = 'streaming'

    if (send.stopped) {
      wire.destroy()
      report('stopped', 'Stopped before any bytes were sent.')
      return outcome({
        ok: false,
        refusals: [refuse('stoppedByOperator')],
        message: 'Stopped before any bytes were sent. Nothing reached the machine.'
          + (wire.deviceMayBeHeld() ? CABLE_HELD_REMEDY : ''),
      })
    }

    /* ── The write loop ── */
    for (let i = 0; i < chunks.length; i++) {
      if (send.stopped) break

      const chunk = chunks[i]
      const bytes = asciiBytes(chunk.text)
      /* 🔴 THE CABLE GETS ITS OWN BUDGET. `machine.writeTimeoutMs` is a socket figure; see
         CABLE_WRITE_TIMEOUT_MS for why applying it to a blocking device write manufactures the
         half-cut sheet it was written to detect. */
      const budget = machine.transport === 'cable' ? CABLE_WRITE_TIMEOUT_MS : machine.writeTimeoutMs
      send.writing = true
      const failure = await wire.write(bytes, budget)
      send.writing = false

      /* "Stop sending" destroys the socket, which makes the write in flight fail
         — so a stop that lands mid-chunk must be reported as a stop and not as a
         write error. The operator's own action is not a fault. */
      if (failure && send.stopped) break

      if (failure) {
        wire.destroy()
        /* 🔴 THE PERCENTAGE IS THE POINT. On 30/12/2026 a job died here twice and
         * the operator could not tell from the old wording how far it had got, or
         * that the machine was now frozen holding the rest. He resent into a hung
         * machine — the single most expensive thing he can do, because the second
         * stream lands on top of the first. So: how far it got, what state that
         * leaves the machine in, and the one instruction that fixes it. */
        const pct = byteTotal > 0 ? Math.round((bytesSent / byteTotal) * 100) : 0
        const partial =
          `It stopped about ${pct}% of the way through - ` +
          `${chunksSent} of ${chunkTotal} chunks, ${bytesSent} of ${byteTotal} bytes.`
        const heldLine = wire.deviceMayBeHeld() ? CABLE_HELD_REMEDY : ''
        report('failed', `Sending stopped on an error. ${partial}`)
        return outcome({
          ok: false,
          refusals: [failure],
          /* 🔴 EVERY SENTENCE HERE IS ABOUT WHAT LEFT PRESSKIT OR WHAT THE
             OPERATOR SHOULD DO — never about what the machine is doing, which
             nothing can know, because it answers nothing. An earlier draft said
             the machine "will sit there waiting for a rest that is not coming"
             and that "the material on the bed is part cut". The first is a
             claim about machine state; the second is simply FALSE in a head-up
             run, where the head never came down and the sheet is untouched. */
          message:
            `The job was cut off partway. ${partial}${heldLine} ` +
            'The rest never left PressKit. Whatever already arrived is in the machine, ' +
            'which reports nothing back, so switch it off and on again before you resend - ' +
            'sending into it as it is now can land a second job on top of the first. ' +
            (args.headDown
              ? 'The head was down on this run, so check the sheet on the bed before reloading.'
              : 'The head never came down on this run, so nothing on the bed was cut.'),
        })
      }

      chunksSent = i + 1
      bytesSent += bytes.length
      report(
        'sending',
        `Sending chunk ${chunksSent} of ${chunkTotal} - ${bytesSent} of ${byteTotal} bytes`,
      )

      /* The pause belongs BETWEEN chunks. After the last one the socket closes,
         which the protocol module says in as many words: the final pause is the
         machine's own business, not ours. */
      if (i < chunks.length - 1 && !send.stopped) {
        await pause(send, chunk.pauseMsAfter)
      }
    }

    if (send.stopped) {
      /* 🔴 THE STOP BRANCH IS WHERE A HELD CABLE IS MOST LIKELY, AND IT WAS THE ONE BRANCH THAT
         SAID NOTHING. `deviceMayBeHeld()` was read only on a write failure; here the refusal
         rendered is `stoppedByOperator`, whose sentence is "You stopped the send. The rest never
         left PressKit." — every word true, and the word that matters absent. */
      const heldLine = wire.deviceMayBeHeld() ? CABLE_HELD_REMEDY : ''
      wire.destroy()
      /* "At least", deliberately. A stop that lands mid-chunk is not counted here — on the
         network the socket is destroyed with a write in flight, on the cable the chunk finishes
         on its own — so this number is a floor, never a boast. */
      const left = `At least ${chunksSent} of ${chunkTotal} chunks (${bytesSent} of ${byteTotal} bytes) had already been sent.`
      report('stopped', `Stopped sending. ${left}`)
      return outcome({
        ok: false,
        refusals: [refuse('stoppedByOperator')],
        message:
          `Stopped sending. ${left} The rest never left PressKit. ` +
          'The machine will finish what it already has - stop the machine at the machine.'
          + heldLine,
      })
    }

    /* ── Graceful close ── */
    report('closing', 'All chunks sent. Closing the connection.')
    /* 🔴 THE HALF-CLOSE HANDSHAKE IS A TCP COURTESY AND HAS NO MEANING ON A CABLE. There the
       close is the Windows handle closing, which is what `destroy` does, and waiting two seconds
       for a 'close' event that can never arrive would add two seconds to every single job. */
    if (!sock) {
      wire.destroy()
    } else
    await new Promise<void>((resolve) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve()
      }
      /* A machine that does not close its half promptly must not hold the UI. */
      const timer = setTimeout(() => {
        sock.destroy()
        finish()
      }, 2000)
      sock.once('close', finish)
      sock.end()
    })

    const seconds = Math.round(((Date.now() - wireStarted) / 1000) * 10) / 10
    report('sent', `Sent ${bytesSent} bytes in ${chunkTotal} chunks, ${seconds}s.`)

    return outcome({
      ok: true,
      refusals: [],
      /* 🔴 THE WORDING. "Sent", and then exactly what that does and does not
         mean. Not "Cut". Not "Done". Not "Finished". */
      message:
        `Sent: ${bytesSent} bytes in ${chunkTotal} chunks over ${seconds}s. ` +
        'This machine never reports back, so this confirms the stream left PressKit - ' +
        'not that the job was cut. Check the machine.' +
        (socketError ? ` (The socket also reported: ${socketError}.)` : '') +
        (unexpectedBytesIn > 0
          ? ` (Unexpected: the machine sent ${unexpectedBytesIn} bytes back. Nothing in PressKit acts on that.)`
          : ''),
    })
  } finally {
    activeSends.delete(sendId)
  }
}

// ─── Finding handover files next to the job ─────────────────────────────────

/* ⚠️ WHY THIS EXISTS INSTEAD OF `fs:listDirectory`. That handler hides every
   dotfile (`file-system.ts:136`) and its watcher is `depth: 0` and dotfile-blind
   (`:714`, `:718`). The handover file is deliberately NOT dot-prefixed so it is
   visible to all of that — but the tab still needs the quote root AND its
   immediate children in one answer, which `fs:listDirectory` cannot give. One
   level down, no deeper: a recursive walk of a job folder full of artwork is a
   disk thrash nobody asked for. */
async function findCutFiles(rootPath: string): Promise<{ files: { path: string; name: string; mtimeMs: number; size: number }[] }> {
  const out: { path: string; name: string; mtimeMs: number; size: number }[] = []

  const scan = async (dir: string): Promise<string[]> => {
    try {
      const entries = await readdir(dir, { withFileTypes: true })
      for (const e of entries) {
        if (e.isFile() && e.name.toLowerCase().endsWith(CUT_FILE_SUFFIX)) {
          const full = join(dir, e.name)
          try {
            const st = await stat(full)
            out.push({ path: full, name: e.name, mtimeMs: st.mtimeMs, size: st.size })
          } catch {
            /* Vanished between readdir and stat. Not an error worth a code. */
          }
        }
      }
      return entries.filter((e) => e.isDirectory()).map((e) => join(dir, e.name))
    } catch {
      return []
    }
  }

  const children = await scan(rootPath)
  for (const child of children) await scan(child)

  out.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return { files: out }
}

// ─── Register All Skycut Handlers ──────────────────────────────────────────

/* 🔴 EVERY ENTRY POINT TO THIS FEATURE IS HERE, AND EVERY ONE IS `ipcMain.handle`.
 * Only PressKit's own renderer can invoke these. The local HTTP server on
 * 127.0.0.1:17824 is not touched, not imported and not extended by this file —
 * no route of any kind is added to it, so no web page in any browser can reach a
 * cutter through PressKit. */
export function registerSkycutHandlers(ipcMain: IpcMain): void {
  // ─ The machine cards ─

  /* The preset table, as data. The renderer renders it as a list to pick from;
     once picked, every field is the user's to edit on the card. */
  ipcMain.handle('skycut:listPresets', async () => SKYCUT_MACHINE_PRESETS_WITH_TRANSPORT)

  ipcMain.handle('skycut:listMachines', async () => loadMachines())

  /* Upsert by id. Validated through the same `coerceRecord` the reads use, so a
     card cannot be stored in a shape the loader would later reject. */
  ipcMain.handle('skycut:saveMachine', async (_e, raw: unknown) => {
    const r = coerceRecord(raw)
    if (!r.ok) return { ok: false, refusals: r.refusals }
    const { machines } = loadMachines()
    const i = machines.findIndex((m) => m.id === r.record.id)
    if (i >= 0) machines[i] = r.record
    else machines.push(r.record)
    store.set(MACHINES_KEY, machines)
    /* First card saved becomes the active one; after that the choice is the
       user's and is never silently moved. */
    if (!isStr(store.get(ACTIVE_KEY))) store.set(ACTIVE_KEY, r.record.id)
    return { ok: true, refusals: [], machine: r.record }
  })

  ipcMain.handle('skycut:deleteMachine', async (_e, machineId: string) => {
    const { machines, activeMachineId } = loadMachines()
    const left = machines.filter((m) => m.id !== machineId)
    store.set(MACHINES_KEY, left)
    if (activeMachineId === machineId) {
      store.set(ACTIVE_KEY, left.length > 0 ? left[0].id : null)
    }
    return { ok: true, machines: left }
  })

  ipcMain.handle('skycut:setActiveMachine', async (_e, machineId: string) => {
    const found = findMachine(machineId)
    if (!found.ok) return { ok: false, refusals: found.refusals }
    store.set(ACTIVE_KEY, machineId)
    return { ok: true, refusals: [] }
  })

  // ─ The job ─

  ipcMain.handle('skycut:findCutFiles', async (_e, rootPath: string) => {
    if (!isStr(rootPath) || rootPath.trim() === '') return { files: [] }
    return findCutFiles(rootPath)
  })

  /**
   * 🔴 SAFETY RULE 3's ONLY DOOR. Plans the job with nothing connected — no
   * socket is opened anywhere in this handler — and hands back the footprint in
   * millimetres along with the token the send will demand. The operator reads
   * `description` BEFORE the send is armed. That is the whole purpose.
   */
  ipcMain.handle(
    'skycut:planJob',
    async (_e, filePath: string, machineId: string | null, options: SkycutSendOptions): Promise<SkycutPlanJobResult> => {
      /* 🔴 NO MACHINE ID MEANS "THE ONE THE FILE NAMES", which is the ordinary
         path since 08/10/2026: the machine is set up in PressCal and travels
         with the job, so this app has no card to look up. An id that IS given
         wins — that is the operator's own pick, and the fallback when the file's
         machine cannot be trusted (see `buildPlan`). */
      let card: SkycutMachineRecord | null = null
      if (machineId) {
        const found = findMachine(machineId)
        if (!found.ok) return { ok: false, refusals: found.refusals, notes: [] }
        card = found.machine
      }
      /* A caller that named no mode gets the DRY RUN, named from the protocol's
         own constant rather than spelled out here. The tab's row-filling pass
         takes this path, and the fallback for a missing mode must be the one
         mode that cannot put the head down. */
      const built = await buildPlan(filePath, card, options ?? { mode: SKYCUT_DRY_RUN_MODE })
      if (!built.ok) return { ok: false, refusals: built.refusals, notes: built.notes }
      return { ok: true, planned: built.planned }
    },
  )

  // ─ Reachability, as its own action ─

  ipcMain.handle('skycut:probe', async (_e, machineId: string): Promise<SkycutProbeResult> => {
    const found = findMachine(machineId)
    if (!found.ok) {
      return { ok: false, ms: 0, refusals: found.refusals, message: 'No such machine card.' }
    }
    return probeMachine(found.machine)
  })

  /* The same instrument the send uses, offered on its own so the operator can
     ask "is the line any good right now?" without arming a job. Writes nothing,
     exactly like `skycut:probe`, and is safe with a knife fitted. */
  ipcMain.handle('skycut:checkLine', async (_e, machineId: string): Promise<SkycutLineCheck> => {
    const found = findMachine(machineId)
    if (!found.ok) {
      return {
        attempts: 0,
        opened: 0,
        openMs: [],
        heldSurvived: false,
        heldOutcome: 'neverOpened',
        heldMs: 0,
        heldOpenMs: null,
        verdict: 'dead',
        stopped: false,
        message: 'No such machine card.',
        refusals: found.refusals,
      }
    }
    return checkLine(found.machine)
  })

  // ─ The send ─

  /**
   * Re-plans from the file on disk, checks the result against the token the
   * operator was shown, and only then opens a socket.
   *
   * 🔴 Nothing here can report that a job was cut, because nothing can know. The
   * result says what left.
   */
  ipcMain.handle(
    'skycut:send',
    async (
      event: IpcMainInvokeEvent,
      filePath: string,
      machineId: string,
      options: SkycutSendOptions,
      token: string,
    ): Promise<SkycutSendResult> => {
      const empty = {
        sendId: '',
        chunksSent: 0,
        chunkTotal: 0,
        bytesSent: 0,
        byteTotal: 0,
        elapsedMs: 0,
        stopped: false,
      }

      /* Same rule as `planJob`: no id means the machine the FILE names. The plan
         token is what keeps this honest — it hashes the machine the stream was
         built for, so a send cannot be made to one machine against a footprint
         shown for another. */
      let card: SkycutMachineRecord | null = null
      if (machineId) {
        const found = findMachine(machineId)
        if (!found.ok) {
          return { ...empty, ok: false, refusals: found.refusals, message: 'No such machine card. Nothing was sent.' }
        }
        card = found.machine
      }

      if (!isStr(token) || token === '') {
        return {
          ...empty,
          ok: false,
          refusals: [refuse('planTokenMissing')],
          message:
            'Nothing was sent: this job was never planned, so its footprint was never shown. ' +
            'Plan it first and read the millimetres.',
        }
      }

      const built = await buildPlan(filePath, card, options)
      if (!built.ok) {
        return {
          ...empty,
          ok: false,
          refusals: built.refusals,
          message: 'Nothing was sent: the job was refused. See the reasons.',
        }
      }

      /* 🔴 SAFETY RULE 3, enforced. A mismatch means the file, the machine, the
         mode or the geometry is not what produced the footprint somebody read. */
      if (built.planned.planToken !== token) {
        return {
          ...empty,
          ok: false,
          refusals: [refuse('planTokenMismatch', 'the file, machine or mode changed since it was planned')],
          message:
            'Nothing was sent: this is not the job whose footprint was shown. ' +
            'The file on disk, the machine or the mode changed. Plan it again and re-read the millimetres.',
        }
      }

      const f = built.planned.footprintMm
      const footprintLine =
        `Footprint ${(Math.round(f.w * 100) / 100).toFixed(2)} x ${(Math.round(f.h * 100) / 100).toFixed(2)} mm.`

      return sendStreamToMachine({
        /* The machine the PLAN was built for, not the card that was looked up — on
           the ordinary path there is no card, and the plan token already pinned
           this exact machine to this exact stream. */
        machine: built.planned.machine,
        chunks: built.chunks,
        byteTotal: built.planned.byteLength,
        footprintLine,
        headDown: skycutModeIsHeadDown(built.planned.mode),
        /* Only an explicit 'skip' from the operator skips it. Anything else —
           absent, misspelt, a stale caller that predates this field — measures
           the line, which is the side to fail on. */
        lineCheck: options?.lineCheck === 'skip' ? 'skip' : 'require',
        onProgress: (p) => {
          /* Same pattern as `batch:progress`: straight back to the renderer that
             asked, and only while it is still there. */
          if (!event.sender.isDestroyed()) event.sender.send('skycut:progress', p)
        },
      })
    },
  )

  /* 🔴 "Stop sending", not "cancel". See `stopSending` for what it cannot do. */
  ipcMain.handle('skycut:stopSending', async (_e, sendId: string) => stopSending(sendId))

  /* So a renderer can offer to stop a send that PressCal started. */
  ipcMain.handle('skycut:cutFromFile', async (_e, filePath: string, options: SkycutSendOptions) =>
    cutFromFile(filePath, options),
  )

  /* So a renderer that was reloaded mid-send can find the send again rather than
     leaving a socket running with nothing watching it. */
  ipcMain.handle('skycut:activeSends', async () =>
    [...activeSends.values()].map((s) => ({ sendId: s.sendId, machineId: s.machineId, stopped: s.stopped })),
  )
}
