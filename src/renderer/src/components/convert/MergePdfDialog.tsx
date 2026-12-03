import { useState, useEffect, useCallback, useMemo } from 'react'
import {
  Combine, X, ArrowUp, ArrowDown, GripVertical, Plus, Trash2,
  Loader2, CheckCircle, XCircle, FolderOpen, AlertTriangle, FileText, Image as ImageIcon
} from 'lucide-react'
import { formatFileSize } from '@/lib/file-types'

interface EntryInfo {
  path: string
  kind: 'pdf' | 'image'
  ok: boolean
  pages: number
  widthMm: number
  heightMm: number
  mixedSizes: boolean
  encrypted: boolean
  dpi?: number | null
  widthPx?: number
  heightPx?: number
  colour?: string | null
  bits?: number
  error?: string
}

interface MergeResult {
  success: boolean
  outputPath: string
  pages: number
  outputSize: number
  error?: string
}

const IMAGE_RE = /\.(jpe?g|tiff?|png)$/i
export const isImageName = (name: string) => IMAGE_RE.test(name)
export const isPdfName = (name: string) => /\.pdf$/i.test(name)

const nameOf = (p: string) => p.split(/[/\\]/).pop() || p
const dirOf = (p: string) => p.slice(0, Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/')))
/** "page 2" before "page 10" — the order a person means, not the order a computer sorts. */
const naturalCompare = (a: string, b: string) =>
  nameOf(a).localeCompare(nameOf(b), undefined, { numeric: true, sensitivity: 'base' })
const mm = (px: number, dpi: number) => Math.round((px / dpi) * 25.4)

/**
 * One dialog for both jobs: combine PDFs, and make PDFs from images (TIFF / JPG / PNG) — the two
 * mix freely. Images keep their colour numbers (see image-to-pdf.ts); their page size comes from
 * their dpi, which the user can change, and MUST type when the file does not state one.
 */
export function MergePdfDialog({ paths, skipped, intent = 'combine', onClose, onDone }: {
  paths: string[]
  /** 'convert' = came from Convert → PDF (images, one PDF each by default); 'combine' = many files into one. */
  intent?: 'convert' | 'combine'
  /** How many selected files were left out (not PDF and not an image). */
  skipped: number
  onClose: () => void
  onDone: () => void
}) {
  const [items, setItems] = useState<EntryInfo[]>([])
  /** dpi typed by the user, per path. Empty string = typed nothing. */
  const [dpiEdits, setDpiEdits] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(true)
  const [outName, setOutName] = useState('')
  const [nameTouched, setNameTouched] = useState(false)
  const [eachSeparately, setEachSeparately] = useState(intent === 'convert')
  const [running, setRunning] = useState(false)
  const [result, setResult] = useState<MergeResult | null>(null)
  const [eachResults, setEachResults] = useState<MergeResult[] | null>(null)
  const [dragIndex, setDragIndex] = useState<number | null>(null)
  const [overIndex, setOverIndex] = useState<number | null>(null)

  const resetResult = () => { setResult(null); setEachResults(null) }

  const addPaths = useCallback(async (newPaths: string[]) => {
    const fresh = newPaths.filter(p => !items.some(i => i.path.toLowerCase() === p.toLowerCase()))
    if (!fresh.length) return
    setLoading(true)
    const infos: EntryInfo[] = await window.api.pdfMerge.inspect(fresh)
    setItems(prev => [...prev, ...infos])
    setLoading(false)
  }, [items])

  // First load: the selection, in natural name order.
  useEffect(() => {
    const sorted = [...paths].sort(naturalCompare)
    window.api.pdfMerge.inspect(sorted).then((infos: EntryInfo[]) => {
      setItems(infos)
      setLoading(false)
    })
  }, [paths])

  // The suggested name follows the first file and the count, until the user types their own.
  const firstPath = items[0]?.path
  useEffect(() => {
    if (nameTouched || !firstPath) return
    window.api.pdfMerge.suggestName(firstPath, items.length).then((p: string) => setOutName(nameOf(p)))
  }, [firstPath, items.length, nameTouched])

  const move = (from: number, to: number) => {
    if (to < 0 || to >= items.length || from === to) return
    setItems(prev => {
      const next = [...prev]
      const [it] = next.splice(from, 1)
      next.splice(to, 0, it)
      return next
    })
    resetResult()
  }

  const remove = (i: number) => { setItems(prev => prev.filter((_, k) => k !== i)); resetResult() }

  const allImages = items.length > 0 && items.every(i => i.kind === 'image')
  const allPdfs = items.length > 0 && items.every(i => i.kind === 'pdf')
  const asConvert = intent === 'convert' && allImages
  const separate = eachSeparately && asConvert && items.length > 1
  const title = asConvert ? 'Convert to PDF' : allPdfs ? 'Combine PDFs' : 'Combine into one PDF'

  /** The dpi an image will be placed at: typed > stated > none. */
  const dpiFor = (it: EntryInfo): number | null => {
    const typed = dpiEdits[it.path]
    if (typed !== undefined && typed.trim() !== '') {
      const n = Number(typed.replace(',', '.'))
      return n > 0 ? n : null
    }
    return it.dpi ?? null
  }

  const good = items.filter(i => i.ok)
  const bad = items.filter(i => !i.ok)
  const needDpi = good.filter(i => i.kind === 'image' && !dpiFor(i))
  const totalPages = good.reduce((s, i) => s + i.pages, 0)
  const sizesDiffer = useMemo(() => {
    const sizes = new Set(good.map(i => {
      const d = i.kind === 'image' ? dpiFor(i) : null
      return i.kind === 'image' && d && i.widthPx && i.heightPx ? `${mm(i.widthPx, d)}x${mm(i.heightPx, d)}` : `${i.widthMm}x${i.heightMm}`
    }))
    return sizes.size > 1 || good.some(i => i.mixedSizes)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [good, dpiEdits])

  const outDir = items.length ? dirOf(items[0].path) : ''
  const cleanName = outName.trim()
  const finalName = cleanName.toLowerCase().endsWith('.pdf') ? cleanName : `${cleanName}.pdf`
  const minCount = asConvert ? 1 : 2

  // A disabled button always says why.
  const blockedReason =
    loading ? 'Reading files…'
    : bad.length ? 'Remove the files marked in red first'
    : good.length < minCount ? (good.length === 0 ? 'Add a file' : 'Add at least two files')
    : needDpi.length ? `Type the dpi for ${needDpi.length === 1 ? 'the image that does' : `the ${needDpi.length} images that do`} not say it`
    : !separate && !cleanName ? 'Give the new file a name'
    : !separate && /[<>:"/\\|?*]/.test(cleanName) ? 'The name contains characters Windows does not allow (< > : " / \\ | ? *)'
    : null

  // Images always travel with the dpi shown on screen, so what the user sees is what is built.
  const inputs = () => good.map(i => (i.kind === 'image' ? { path: i.path, dpi: dpiFor(i) ?? undefined } : { path: i.path }))

  const run = async () => {
    if (blockedReason) return
    setRunning(true)
    resetResult()
    try {
      if (separate) {
        const res: MergeResult[] = await window.api.pdfMerge.runEach(inputs())
        setEachResults(res)
        if (res.some(r => r.success)) onDone()
      } else {
        const res: MergeResult = await window.api.pdfMerge.run(inputs(), `${outDir}\\${finalName}`)
        setResult(res)
        if (res.success) onDone()
      }
    } catch (err: any) {
      setResult({ success: false, outputPath: '', pages: 0, outputSize: 0, error: err?.message || 'Failed' })
    } finally {
      setRunning(false)
    }
  }

  const addMore = async () => {
    const picked: string[] = await window.api.pdfMerge.pickFiles(outDir || undefined)
    if (picked.length) { await addPaths(picked); resetResult() }
  }

  const finished = !!result?.success || !!eachResults?.every(r => r.success)

  return (
    <div className="flex flex-col" style={{ background: 'var(--th-bg-secondary)', maxHeight: '75vh' }}>
      {/* Header */}
      <div className="flex items-center" style={{ padding: '16px 20px', borderBottom: '1px solid var(--th-border)', gap: 10 }}>
        <Combine size={16} style={{ color: 'var(--th-accent)' }} />
        <div style={{ flex: 1 }}>
          <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--th-text-primary)' }}>{title}</div>
          <div style={{ fontSize: 11, color: 'var(--th-text-muted)', marginTop: 2 }}>
            {items.length > 1 ? 'Drag to set the order. ' : ''}
            Nothing is re-compressed; CMYK stays CMYK with the same values.
          </div>
        </div>
        <button onClick={onClose} className="hover:bg-bg-hover" style={{ padding: 6, borderRadius: 6, background: 'none', border: 'none', cursor: 'pointer', color: 'var(--th-text-muted)' }}>
          <X size={16} />
        </button>
      </div>

      {/* File list */}
      <div style={{ flex: 1, overflowY: 'auto', minHeight: 0, padding: '12px 16px' }}>
        {items.map((it, i) => {
          const d = it.kind === 'image' ? dpiFor(it) : null
          const missing = it.ok && it.kind === 'image' && !d
          const sizeText = it.kind === 'image'
            ? (d && it.widthPx && it.heightPx ? `${mm(it.widthPx, d)}×${mm(it.heightPx, d)} mm` : 'size unknown until dpi is set')
            : `${it.widthMm}×${it.heightMm} mm`
          return (
            <div
              key={it.path}
              draggable
              onDragStart={(e) => { setDragIndex(i); e.dataTransfer.effectAllowed = 'move' }}
              onDragOver={(e) => { e.preventDefault(); setOverIndex(i) }}
              onDragLeave={() => setOverIndex(o => (o === i ? null : o))}
              onDrop={(e) => { e.preventDefault(); if (dragIndex !== null) move(dragIndex, i); setDragIndex(null); setOverIndex(null) }}
              onDragEnd={() => { setDragIndex(null); setOverIndex(null) }}
              className="flex items-center"
              style={{
                gap: 10, padding: '8px 10px', marginBottom: 4, borderRadius: 8,
                background: overIndex === i && dragIndex !== i ? 'var(--th-bg-hover)' : 'var(--th-bg-primary)',
                border: `1px solid ${!it.ok ? 'rgba(239,68,68,0.5)' : missing ? 'rgba(245,158,11,0.6)' : 'var(--th-border)'}`,
                opacity: dragIndex === i ? 0.4 : 1, cursor: items.length > 1 ? 'grab' : 'default',
              }}
            >
              {items.length > 1 && <GripVertical size={14} style={{ color: 'var(--th-text-muted)', flexShrink: 0 }} />}
              {items.length > 1 && <span style={{ fontSize: 11, color: 'var(--th-text-muted)', width: 18, textAlign: 'right', flexShrink: 0 }}>{i + 1}</span>}
              {it.kind === 'image'
                ? <ImageIcon size={14} style={{ color: it.ok ? 'var(--th-text-muted)' : '#ef4444', flexShrink: 0 }} />
                : <FileText size={14} style={{ color: it.ok ? 'var(--th-text-muted)' : '#ef4444', flexShrink: 0 }} />}
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 12, color: 'var(--th-text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {nameOf(it.path)}
                </div>
                <div style={{ fontSize: 10, color: !it.ok ? '#ef4444' : missing ? '#d97706' : 'var(--th-text-muted)', marginTop: 1 }}>
                  {!it.ok ? it.error
                    : `${it.pages} page${it.pages === 1 ? '' : 's'} · ${sizeText}${it.mixedSizes ? ' (sizes vary)' : ''}`
                      + (it.kind === 'image' && it.colour ? ` · ${it.colour}${it.bits === 16 ? ' 16-bit' : ''}` : '')}
                </div>
              </div>
              {it.ok && it.kind === 'image' && (
                <label className="flex items-center" style={{ gap: 4, flexShrink: 0 }} title={it.dpi ? `The file says ${it.dpi} dpi. Type another value to change the page size.` : 'This file does not say its dpi — type it.'}>
                  <input
                    value={dpiEdits[it.path] ?? (it.dpi ? String(it.dpi) : '')}
                    placeholder="?"
                    onChange={e => { const v = e.target.value; setDpiEdits(prev => ({ ...prev, [it.path]: v })); resetResult() }}
                    inputMode="decimal"
                    style={{
                      width: 52, padding: '4px 6px', fontSize: 12, textAlign: 'center',
                      background: 'var(--th-bg-secondary)', borderRadius: 5, outline: 'none',
                      border: `1px solid ${missing ? '#d97706' : 'var(--th-border)'}`, color: 'var(--th-text-primary)',
                    }}
                  />
                  <span style={{ fontSize: 10, color: 'var(--th-text-muted)' }}>dpi</span>
                </label>
              )}
              {items.length > 1 && <>
                <IconBtn title="Move up" disabled={i === 0} onClick={() => move(i, i - 1)}><ArrowUp size={13} /></IconBtn>
                <IconBtn title="Move down" disabled={i === items.length - 1} onClick={() => move(i, i + 1)}><ArrowDown size={13} /></IconBtn>
              </>}
              <IconBtn title="Remove from list (the file itself is not touched)" onClick={() => remove(i)}><Trash2 size={13} /></IconBtn>
            </div>
          )
        })}

        {loading && (
          <div className="flex items-center" style={{ gap: 8, padding: 10, fontSize: 12, color: 'var(--th-text-muted)' }}>
            <Loader2 size={14} className="animate-spin" /> Reading files…
          </div>
        )}

        <button
          onClick={addMore}
          className="flex items-center hover:bg-bg-hover"
          style={{ gap: 6, marginTop: 6, padding: '7px 10px', fontSize: 12, borderRadius: 6, background: 'none', border: '1px dashed var(--th-border)', color: 'var(--th-text-secondary)', cursor: 'pointer', width: '100%', justifyContent: 'center' }}
        >
          <Plus size={13} /> Add files (PDF, TIFF, JPG, PNG)…
        </button>

        {skipped > 0 && (
          <Note>{skipped} selected file{skipped === 1 ? ' is' : 's are'} not PDF or image and {skipped === 1 ? 'was' : 'were'} left out.</Note>
        )}
        {needDpi.length > 0 && !loading && (
          <Note>An image that does not say its dpi has no real size. Type the dpi it was made for (for example 300) — PressKit will not guess.</Note>
        )}
        {sizesDiffer && !loading && !separate && (
          <Note>The pages are not all the same size. Each page keeps its own size in the PDF.</Note>
        )}
      </div>

      {/* Output + action */}
      <div style={{ padding: '14px 20px', borderTop: '1px solid var(--th-border)', flexShrink: 0 }}>
        {asConvert && items.length > 1 && (
          <div className="flex items-center" style={{ gap: 16, marginBottom: 10 }}>
            <Radio checked={!eachSeparately} onChange={() => { setEachSeparately(false); resetResult() }} label="One PDF with all images" />
            <Radio checked={eachSeparately} onChange={() => { setEachSeparately(true); resetResult() }} label="One PDF per image" />
          </div>
        )}

        {separate ? (
          <div style={{ fontSize: 11, color: 'var(--th-text-muted)' }}>
            Each PDF is saved next to its image, with the same name (photo.tif → photo.pdf).
          </div>
        ) : (
          <>
            <div style={{ fontSize: 11, color: 'var(--th-text-muted)', marginBottom: 6 }}>
              New file, saved next to the first one{outDir ? ` (${nameOf(outDir)})` : ''}:
            </div>
            <input
              value={outName}
              onChange={e => { setOutName(e.target.value); setNameTouched(true); resetResult() }}
              spellCheck={false}
              style={{
                width: '100%', padding: '7px 10px', fontSize: 12, boxSizing: 'border-box',
                background: 'var(--th-bg-primary)', border: '1px solid var(--th-border)',
                borderRadius: 6, color: 'var(--th-text-primary)', outline: 'none',
              }}
            />
          </>
        )}

        {result && <ResultLine r={result} />}
        {result?.success && nameOf(result.outputPath) !== finalName && (
          <div style={{ fontSize: 11, color: 'var(--th-text-muted)', marginTop: 4 }}>
            A file named {finalName} already existed, so the new one got the next free name.
          </div>
        )}
        {eachResults && (
          <div style={{ maxHeight: 120, overflowY: 'auto' }}>
            {eachResults.map((r, k) => <ResultLine key={k} r={r} />)}
          </div>
        )}

        <div className="flex items-center" style={{ gap: 10, marginTop: 12 }}>
          <span style={{ flex: 1, fontSize: 11, color: blockedReason ? 'var(--th-text-muted)' : 'var(--th-text-secondary)' }}>
            {blockedReason ?? (separate ? `${good.length} PDFs` : `${good.length} file${good.length === 1 ? '' : 's'} · ${totalPages} page${totalPages === 1 ? '' : 's'}`)}
          </span>
          <button
            onClick={finished ? onClose : run}
            disabled={(!!blockedReason || running) && !finished}
            title={blockedReason ?? undefined}
            className="flex items-center"
            style={{
              gap: 6, padding: '8px 16px', fontSize: 13, fontWeight: 600, borderRadius: 8, border: 'none',
              background: blockedReason && !finished ? 'var(--th-bg-hover)' : 'var(--th-accent)',
              color: blockedReason && !finished ? 'var(--th-text-muted)' : '#fff',
              cursor: blockedReason && !finished ? 'not-allowed' : 'pointer',
            }}
          >
            {running ? <Loader2 size={14} className="animate-spin" /> : <Combine size={14} />}
            {finished ? 'Done' : running ? 'Working…' : asConvert ? 'Convert to PDF' : 'Combine'}
          </button>
        </div>
      </div>
    </div>
  )
}

function ResultLine({ r }: { r: MergeResult }) {
  return (
    <div style={{
      marginTop: 8, padding: 10, borderRadius: 8,
      background: r.success ? 'rgba(34,197,94,0.08)' : 'rgba(239,68,68,0.08)',
      border: `1px solid ${r.success ? 'rgba(34,197,94,0.2)' : 'rgba(239,68,68,0.2)'}`,
    }}>
      <div className="flex items-center" style={{ gap: 8 }}>
        {r.success ? <CheckCircle size={15} style={{ color: '#22c55e' }} /> : <XCircle size={15} style={{ color: '#ef4444' }} />}
        <span style={{ fontSize: 12, flex: 1, color: r.success ? 'var(--th-text-primary)' : '#ef4444', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {r.success
            ? `${nameOf(r.outputPath)} — ${r.pages} page${r.pages === 1 ? '' : 's'}, ${formatFileSize(r.outputSize)}`
            : `${r.outputPath ? nameOf(r.outputPath) + ': ' : ''}${r.error}`}
        </span>
        {r.success && (
          <button
            onClick={() => window.api.shell.showInFolder(r.outputPath)}
            className="flex items-center"
            style={{ gap: 4, color: 'var(--th-accent)', fontSize: 12, background: 'none', border: 'none', cursor: 'pointer', padding: 0, flexShrink: 0 }}
          >
            <FolderOpen size={13} /> Show
          </button>
        )}
      </div>
    </div>
  )
}

function Radio({ checked, onChange, label }: { checked: boolean; onChange: () => void; label: string }) {
  return (
    <label className="flex items-center cursor-pointer" style={{ gap: 6, fontSize: 12, color: 'var(--th-text-secondary)' }}>
      <input type="radio" checked={checked} onChange={onChange} style={{ accentColor: 'var(--th-accent)' }} />
      {label}
    </label>
  )
}

function IconBtn({ children, onClick, disabled, title }: {
  children: React.ReactNode; onClick: () => void; disabled?: boolean; title: string
}) {
  return (
    <button
      title={title}
      onClick={disabled ? undefined : onClick}
      className={disabled ? '' : 'hover:bg-bg-hover'}
      style={{
        padding: 5, borderRadius: 5, background: 'none', border: 'none', flexShrink: 0,
        color: disabled ? 'var(--th-border)' : 'var(--th-text-muted)', cursor: disabled ? 'default' : 'pointer',
      }}
    >
      {children}
    </button>
  )
}

function Note({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex items-start" style={{ gap: 6, marginTop: 10, fontSize: 11, color: 'var(--th-text-muted)', lineHeight: 1.5 }}>
      <AlertTriangle size={12} style={{ flexShrink: 0, marginTop: 2, color: '#f59e0b' }} />
      <span>{children}</span>
    </div>
  )
}
