/**
 * COMBINE PDFs INTO ONE FILE.
 *
 * Pages are COPIED, not re-drawn: pdf-lib's copyPages carries each page's content stream, fonts,
 * images and boxes (Media/Trim/Bleed) across untouched. That is the whole point — a print file
 * that went through a re-rendering merge (Ghostscript pdfwrite) can come out with re-compressed
 * images, converted colours or substituted fonts. Here the bytes of every page stay the customer's.
 *
 * Saved with `useObjectStreams: false` — a classic `xref` table, no compressed object streams.
 * Same lesson as PressCal 01/12/2026: the UV printer's RIP showed NOTHING for a PDF written in
 * pdf-lib's default (PDF 1.5-style) structure. A file a machine will not open is worse than a
 * slightly bigger one.
 *
 * Encrypted PDFs are refused, never "merged": pdf-lib can load them with ignoreEncryption, but the
 * page contents stay encrypted with the ORIGINAL file's key, so the merged file would show blank
 * or garbage pages — silently. Better to say so before anything is written.
 */
import type { IpcMain } from 'electron'
import { dialog, BrowserWindow } from 'electron'
import { promises as fsp } from 'fs'
import { basename, dirname, extname, join } from 'path'
import { isImagePath, inspectImage, addImagePages, pxToMm } from './image-to-pdf'

const PT_TO_MM = 25.4 / 72

export interface PdfInfo {
  path: string
  kind: 'pdf' | 'image'
  ok: boolean
  pages: number
  /** First page's visible size (TrimBox if set, else MediaBox), mm, rounded. */
  widthMm: number
  heightMm: number
  /** True when not every page has the same size as the first. */
  mixedSizes: boolean
  encrypted: boolean
  /** Images only: the dpi the file states, null when it states none (the user must choose). */
  dpi?: number | null
  /** Images only: pixel size of the first page, so the dialog can recompute mm for a chosen dpi. */
  widthPx?: number
  heightPx?: number
  colour?: string | null
  bits?: number
  error?: string
}

/** One entry to put in the PDF. `dpi` is required for an image that states none. */
export interface MergeInput {
  path: string
  dpi?: number
}

export interface MergeResult {
  success: boolean
  outputPath: string
  pages: number
  outputSize: number
  error?: string
}

async function loadPdf(path: string) {
  const { PDFDocument } = await import('pdf-lib')
  const bytes = await fsp.readFile(path)
  return PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false })
}

export async function inspectEntry(path: string): Promise<PdfInfo> {
  if (!isImagePath(path)) return inspectPdf(path)
  const img = await inspectImage(path)
  const first = img.pages[0]
  const base: PdfInfo = {
    path, kind: 'image', ok: img.ok, pages: img.pages.length, encrypted: false,
    widthMm: first && img.dpi ? pxToMm(first.widthPx, img.dpi) : 0,
    heightMm: first && img.dpi ? pxToMm(first.heightPx, img.dpi) : 0,
    mixedSizes: img.pages.some(p => p.widthPx !== first?.widthPx || p.heightPx !== first?.heightPx),
    dpi: img.dpi, widthPx: first?.widthPx, heightPx: first?.heightPx, colour: img.colour, bits: img.bits,
    error: img.error,
  }
  return base
}

export async function inspectPdf(path: string): Promise<PdfInfo> {
  const base: PdfInfo = { path, kind: 'pdf', ok: false, pages: 0, widthMm: 0, heightMm: 0, mixedSizes: false, encrypted: false }
  try {
    const doc = await loadPdf(path)
    const pages = doc.getPages()
    const sizeOf = (p: (typeof pages)[number]) => {
      const box = p.getTrimBox()
      return [Math.round(box.width * PT_TO_MM), Math.round(box.height * PT_TO_MM)] as const
    }
    const [w, h] = pages.length ? sizeOf(pages[0]) : [0, 0]
    const mixedSizes = pages.some(p => { const [pw, ph] = sizeOf(p); return pw !== w || ph !== h })
    if (doc.isEncrypted) {
      return { ...base, pages: pages.length, widthMm: w, heightMm: h, mixedSizes, encrypted: true,
        error: 'Password-protected PDF — cannot be combined' }
    }
    return { ...base, ok: true, pages: pages.length, widthMm: w, heightMm: h, mixedSizes }
  } catch (err: any) {
    return { ...base, error: `Cannot read this PDF (${err?.message || 'unknown error'})` }
  }
}

/** "name.pdf" → "name (2).pdf" … until nothing is overwritten. */
export async function uniquePath(path: string): Promise<string> {
  const ext = extname(path)
  const stem = path.slice(0, path.length - ext.length)
  let candidate = path
  for (let n = 2; ; n++) {
    try { await fsp.access(candidate) } catch { return candidate }
    candidate = `${stem} (${n})${ext}`
  }
}

export async function mergePdfs(inputs: MergeInput[], outputPath: string, minInputs = 2): Promise<MergeResult> {
  const fail = (error: string): MergeResult => ({ success: false, outputPath, pages: 0, outputSize: 0, error })
  const inputPaths = inputs.map(i => i.path)
  if (inputs.length < minInputs) return fail(minInputs > 1 ? 'Choose at least two files' : 'Choose a file')
  if (extname(outputPath).toLowerCase() !== '.pdf') return fail('The output name must end in .pdf')
  if (inputPaths.some(p => p.toLowerCase() === outputPath.toLowerCase())) {
    return fail('The output file cannot be one of the files being combined')
  }

  try {
    const { PDFDocument } = await import('pdf-lib')
    const out = await PDFDocument.create()
    for (const input of inputs) {
      const p = input.path
      if (isImagePath(p)) {
        // The dpi the user typed wins; otherwise the file's own. Never a silent default.
        const dpi = input.dpi ?? (await inspectImage(p)).dpi
        if (!dpi) return fail(`${basename(p)} does not say its dpi — choose one, nothing was written`)
        await addImagePages(out, p, dpi)
        await new Promise(r => setImmediate(r))
        continue
      }
      const src = await loadPdf(p)
      if (src.isEncrypted) return fail(`${basename(p)} is password-protected — nothing was written`)
      const copied = await out.copyPages(src, src.getPageIndices())
      for (const page of copied) out.addPage(page)
      // Let the main process breathe between big files.
      await new Promise(r => setImmediate(r))
    }
    out.setProducer('PressKit')
    out.setCreator('PressKit')
    const bytes = await out.save({ useObjectStreams: false })
    await fsp.writeFile(outputPath, bytes)
    return { success: true, outputPath, pages: out.getPageCount(), outputSize: bytes.length }
  } catch (err: any) {
    return fail(err?.message || 'Combining failed')
  }
}

export function registerPdfMergeHandlers(ipcMain: IpcMain): void {
  ipcMain.handle('pdfMerge:inspect', async (_e, paths: string[]) => {
    // One at a time: a folder of 50×70 TIFFs decoded in parallel would eat the memory.
    const out: PdfInfo[] = []
    for (const p of paths) out.push(await inspectEntry(p))
    return out
  })

  ipcMain.handle('pdfMerge:suggestName', async (_e, firstPath: string, count: number) => {
    const stem = basename(firstPath, extname(firstPath))
    // One image → photo.pdf; several files → photo_combined.pdf
    return uniquePath(join(dirname(firstPath), count > 1 ? `${stem}_combined.pdf` : `${stem}.pdf`))
  })

  ipcMain.handle('pdfMerge:pickFiles', async (e, startDir?: string) => {
    const win = BrowserWindow.fromWebContents(e.sender)
    const opts = {
      title: 'Add files',
      defaultPath: startDir,
      properties: ['openFile', 'multiSelections'] as Array<'openFile' | 'multiSelections'>,
      filters: [{ name: 'PDF and images', extensions: ['pdf', 'jpg', 'jpeg', 'tif', 'tiff', 'png'] }],
    }
    const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    return res.canceled ? [] : res.filePaths
  })

  ipcMain.handle('pdfMerge:run', async (_e, inputs: MergeInput[], outputPath: string) => {
    // Never overwrite: if the name was taken between suggesting it and pressing the button,
    // the file gets the next free name and the result says which.
    const target = await uniquePath(outputPath)
    return mergePdfs(inputs, target, inputs.every(i => isImagePath(i.path)) ? 1 : 2)
  })

  // One PDF per image, each next to its image: photo.tif → photo.pdf (or "photo (2).pdf").
  ipcMain.handle('pdfMerge:runEach', async (_e, inputs: MergeInput[]) => {
    const results: MergeResult[] = []
    for (const input of inputs) {
      const target = await uniquePath(join(dirname(input.path), basename(input.path, extname(input.path)) + '.pdf'))
      results.push(await mergePdfs([input], target, 1))
    }
    return results
  })
}
