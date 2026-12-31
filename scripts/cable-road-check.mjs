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
  /* ⚠️ THE TAB THIS CHECKS IS NOT WIRED INTO THE APP, and that is deliberate — the owner asked
     for it in those words: «δεν μας νοιάζει ούτε τι μηχανήματα ούτε λίστα με δουλειές ούτε τίποτα.
     Μόνο από presscal εντολές και ρυθμίσεις. Το presskit αναλαμβάνει σιωπηλά.» So nothing in
     REFUSAL_TEXT reaches a screen today; it is kept, and kept complete, because the component is
     the one place a job can be inspected by hand if something ever goes wrong, and a half-filled
     table would be a trap for whoever revives it. The check that guards the channel that DOES
     exist is the next one. */
  const renderer = read('src/renderer/src/components/tools/CuttingPlotter.tsx')
  const missing = codes.filter(c => !new RegExp(`\\n\\s*${c}:`).test(renderer))
  if (missing.length === 0) {
    pass(`all ${codes.length} cable refusals have a sentence in the (unwired) tab`)
  } else {
    fail(`${missing.length} cable refusal code(s) have NO sentence in REFUSAL_TEXT: `
      + `${missing.join(', ')}. The tab does not ship today, but an incomplete table is a trap `
      + 'for whoever wires it back in.')
  }

  /* ── 5b. THE CHANNEL THAT ACTUALLY REACHES A PERSON ──────────────────────────────────────
     🔴 PressCal shows the engine's `message` verbatim, by the owner's own rule, and under it a
     line built as `code: detail` for each refusal. So on the road this app really runs, the
     DETAIL is the sentence a printer reads — and a refusal without one degrades to the bare
     identifier on his screen. Two were shipped that way and both were found by review. */
  const worker = read('src/main/skycut-cable-worker.ts')
  /* Brace-counted, not pattern-matched: these replies embed template literals that contain
     `}` themselves (`${req.serial}`), so a lazy `[^}]*` stops inside the message and reads five
     replies where there are ten. A check that silently measures the wrong thing is worse than
     no check, which is why it refuses below when the count looks too small. */
  const replies = []
  for (let i = worker.indexOf('reply({'); i !== -1; i = worker.indexOf('reply({', i + 1)) {
    let depth = 0
    let j = i + 'reply('.length - 1
    for (; j < worker.length; j++) {
      if (worker[j] === '{' || worker[j] === '(') depth++
      else if (worker[j] === '}' || worker[j] === ')') { depth--; if (depth === 0) break }
    }
    const body = worker.slice(i, j + 1)
    if (/ok: false/.test(body)) replies.push(body)
  }
  const bare = replies.filter(b => !/detail:/.test(b))
    .map(b => (b.match(/code: '([a-zA-Z]+)'/) ?? [])[1] ?? '?')
  if (replies.length < 8) {
    fail(`only ${replies.length} worker refusals found — this check is reading the wrong thing. Fix it.`)
  } else if (bare.length === 0) {
    pass(`all ${replies.length} worker refusals carry a detail a printer can read`)
  } else {
    fail(`${bare.length} worker refusal(s) carry NO detail: ${bare.join(', ')}. PressCal prints `
      + '"code: detail" under the engine\'s message, so these reach the owner as a bare '
      + 'developer identifier — on a screen where every other line is plain English.')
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

/* ── 5c. the question must carry its own number ──────────────────────────────────────────────
   🔴 THE DEFECT THAT MADE THE WHOLE ROAD DEAD, and that three rounds of review and five live
   probes all missed. `ask()` numbered every question, registered the number, and then posted the
   message WITHOUT it. The worker echoes the id it was given; undefined never matches an entry in
   `pending`; every reply was discarded and every call timed out. It survived because each probe
   hand-wrote `{ id: 1, cmd: ... }` and so tested the worker, not the session. */
if (/postMessage\(\{ \.\.\.msg, id \}\)/.test(cable)) {
  pass('the question carries its own number, so the answer can be matched to it')
} else {
  fail('`ask()` posts the message without the id it registered. The worker echoes what it was '
    + 'given, so every reply misses its entry in `pending` and every call dies of its own '
    + 'timeout - the cable road answers nothing, on every road and every command.')
}

/* ── 6. the stop must not tear a cable down mid-write ────────────────────────────────────────
   🔴 THE SECOND REVIEW'S WORST FINDING, AND IT INVERTED THE FIRST FIX. `stopSending` used to call
   `wire.destroy()` unconditionally. On a cable that asks the worker to close, with a 3 s budget,
   through the same machinery whose timeout KILLS the thread — and on a stop the thread is BY
   DEFINITION parked inside `WriteFile`, so the close cannot even be read, the timer always fires,
   and the session kills a thread holding the device. Pressing Stop did not fail to release the
   cutter; it MANUFACTURED the held handle, on a path where doing nothing would have closed it
   cleanly at the next chunk boundary. */
if (/tearDownIsUnsafe\(\) === false\) send\.wire\.destroy\(\)/.test(engine)) {
  pass('the stop leaves a busy cable alone and lets the loop close it')
} else {
  fail('`stopSending` tears the wire down without asking whether that is safe. On a cable that '
    + 'kills a thread parked inside a blocking Windows write and LEAVES THE CUTTER HELD — the '
    + 'stop button creating the very fault it was meant to avoid.')
}

/* ── 7. the remedy must reach every branch that can face an operator ─────────────────────── */
const remedyUses = (engine.match(/deviceMayBeHeld\(\)/g) || []).length
const remedyOpen = /cable\.deviceMayBeHeld/.test(engine)
if (remedyUses >= 3 && remedyOpen && /CABLE_HELD_REMEDY/.test(engine)) {
  pass(`the held-cable remedy is spoken on every failing branch (${remedyUses} reads + the open)`)
} else {
  fail('the held-cable remedy is read on too few branches. It was once read ONLY on a write '
    + 'failure, while the STOP branch — where a held handle is most likely — and the open '
    + 'failure said nothing, so the one sentence that releases the machine never reached him.')
}

/* ── 8. a cable job must not keep an address, on EITHER side ─────────────────────────────── */
if (/host: cableJob \? '' :/.test(engine)) {
  pass('a cable job is stripped of any address the file carried')
} else {
  fail('`machineFromFile` keeps the file\'s host on a cable job. Files written in the hour before '
    + 'the emit-side fix still carry an address, and job folders are a documented re-run path, so '
    + 'such a file can still route a bench job over Wi-Fi to whatever answers there.')
}

/* ── 9. nothing may claim what the machine is doing ──────────────────────────────────────── */
{
  const renderer = read('src/renderer/src/components/tools/CuttingPlotter.tsx')
  const cableLines = renderer.split('\n').filter(l => /^\s*cable[A-Za-z]+:/.test(l))
  const liars = cableLines.filter(l => /\bis cut\b|machine keeps|already received/.test(l))
  if (liars.length === 0) {
    pass('no cable sentence claims what is on the bed or inside the machine')
  } else {
    fail(`${liars.length} cable sentence(s) assert machine or material state: `
      + liars.map(l => l.trim().split(':')[0]).join(', ')
      + '. The machine answers NOTHING, and in a head-up run the sheet is untouched — the engine\'s '
      + 'own message is branched on headDown for exactly that reason, and both land in one panel.')
  }
}

console.log(failed === 0
  ? '\nALL CHECKS PASSED — the road survives the parse, and every refusal has words.\n'
  : `\n${failed} CHECK(S) FAILED.\n`)
process.exit(failed === 0 ? 0 : 1)
