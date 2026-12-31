/**
 * THE CABLE ROAD HAS TO SURVIVE EVERY DOOR IT PASSES THROUGH.
 *
 *     node scripts/cable-road-check.mjs
 *
 * 🔴 WHY THIS EXISTS, AND IT WAS CAUGHT ONE HOUR BEFORE PUBLISHING. On 31/12/2026 the USB cable
 * road was built, typechecked, built into an installer, signed, and uploaded as a draft. An
 * adversarial review then found that it did not work at all, and that the way it failed was the
 * single worst outcome this feature exists to prevent.
 *
 * `parseCutFile` assembles the machine block as an explicit WHITELIST of fields. The two new
 * fields — `transport` and `cableSerial` — were added to the file format and to the engine, and
 * NOT to that list, so they were dropped at the parse, before the engine ever saw them. Every
 * cable job therefore fell back to the network. And because the handover file at that moment
 * still carried the card's address as well, the job went to whatever answered THERE: a cable job
 * for the D24 wired to the bench went out over Wi-Fi to the D60. Right coordinates, wrong
 * machine, no error raised in either program.
 *
 * Nothing failed loudly, because a whitelist is silent about what it leaves out. Hence a check.
 *
 * And a second one, from the same review: not ONE of the ten `cable*` refusal codes had a
 * sentence in the renderer's REFUSAL_TEXT table, so every cable fault would have reached the
 * operator as «Unrecognised reason from the cutter engine: cableNoDevice» — a developer's
 * identifier, in front of a man holding a sheet of vinyl. The engine refuses BY NAME precisely so
 * that table can say the right thing; a code with no entry throws that whole design away.
 *
 * CONNECTS TO NOTHING. Reads three source files.
 */
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => readFileSync(join(root, p), 'utf8')
let failed = 0
const fail = (msg) => { failed++; console.log(`\n  ✗ ${msg}`) }
const pass = (msg) => console.log(`  ✓ ${msg}`)

console.log('\nTHE CABLE ROAD, DOOR BY DOOR\n')

/* ── 1. the parse must carry the road ───────────────────────────────────────────────────────── */
const protocol = read('src/main/skycut-protocol.ts')
const block = protocol.match(/machine = \{[\s\S]*?\n {6}\}/)
if (!block) {
  fail('could not find the machine block that `parseCutFile` assembles — this check is blind, '
    + 'which is worse than failing. Fix the check.')
} else {
  for (const field of ['transport', 'cableSerial']) {
    if (block[0].includes(field)) pass(`the parse carries \`${field}\``)
    else {
      fail(`\`parseCutFile\` builds its machine block WITHOUT \`${field}\`. That block is a `
        + 'whitelist, so the field is dropped at the parse and every cable job silently falls '
        + 'back to the network — the 31/12/2026 defect, exactly.')
    }
  }
  if (protocol.includes("transportRaw !== 'cable' && transportRaw !== 'network'")) {
    pass('an unknown road word is refused by name, not coerced')
  } else {
    fail('an unknown `transport` word is no longer refused by name. A hand-edited file saying '
      + '"usb" would fall through to a road nobody chose.')
  }
}

/* ── 2. the job file must not hand an old build an address to guess with ─────────────────────── */
const engine = read('src/main/skycut-engine.ts')
if (/use\.transport === 'cable'/.test(engine)) {
  pass('the plan an operator reads names the cable, not a fabricated address')
} else {
  fail('the plan description shows `Destination: <host>:<port>` on a cable job too. An IP sends '
    + 'him to the router to check a machine that is wired to the bench.')
}

/* ── 3. every refusal the engine can name must have a sentence for a person ──────────────────── */
const codes = [...engine.matchAll(/\|\s*'(cable[A-Za-z]+)'/g)].map(m => m[1])
if (codes.length < 5) {
  fail(`only ${codes.length} cable refusal codes found in the engine union — this check is `
    + 'probably reading the wrong thing. Fix the check.')
} else {
  const renderer = read('src/renderer/src/components/tools/CuttingPlotter.tsx')
  const missing = codes.filter(c => !new RegExp(`\\n\\s*${c}:`).test(renderer))
  if (missing.length === 0) {
    pass(`all ${codes.length} cable refusals have a sentence in the tab`)
  } else {
    fail(`${missing.length} cable refusal code(s) have NO sentence in REFUSAL_TEXT: `
      + `${missing.join(', ')}. Each of those reaches the operator as the raw identifier.`)
  }
}

/* ── 4. a dead cable session must not quietly start a second thread ──────────────────────────── */
const cable = read('src/main/skycut-cable.ts')
if (/if \(this\.started\) return null/.test(cable) && /deviceMayBeHeld/.test(cable)) {
  pass('a dead session stays dead, and says whether the device is still held')
} else {
  fail('`CableSession` can spawn a replacement thread. A write that timed out leaves the ORIGINAL '
    + 'thread parked inside Windows still holding the cutter; a fresh thread holds nothing and '
    + 'reports a clean close, so the machine stays locked until PressKit quits.')
}

/* ── 5. the cable must not be timed with the socket's stopwatch ──────────────────────────────── */
if (/CABLE_WRITE_TIMEOUT_MS/.test(engine)) {
  pass('the cable has its own write budget')
} else {
  fail('the cable write is bounded by `writeTimeoutMs`, a figure measured for a socket. On this '
    + 'road the call blocks while the MACHINE CUTS, so a healthy dense job trips it and leaves '
    + 'the half-cut sheet the timeout exists to prevent.')
}

console.log(failed === 0
  ? '\nALL CHECKS PASSED — the road survives the parse, and every refusal has words.\n'
  : `\n${failed} CHECK(S) FAILED.\n`)
process.exit(failed === 0 ? 0 : 1)
