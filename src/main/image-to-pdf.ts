/**
 * IMAGE (TIFF / JPG / PNG) → PDF PAGES, WITHOUT TOUCHING THE COLOUR NUMBERS.
 *
 * A print shop puts an image in a PDF to send it to a RIP. The RIP must receive the SAME pixel
 * values the customer's file holds — C20 M40 Y60 K10 must arrive as C20 M40 Y60 K10. Measured
 * 03/12/2026 on sharp 0.33 against TIFFs whose stored bytes were read directly:
 *
 *   CMYK, the obvious `.toColourspace('cmyk')`  → C20 M40 Y60 K10 came out C0 M26 Y50 K27.
 *     It goes CMYK → sRGB → CMYK through profiles. Only `pipelineColourspace('cmyk')` together
 *     with `toColourspace('cmyk')` keeps the stored values (8- and 16-bit).
 *   RGB with an embedded profile, plain `.raw()` → converted to sRGB (P3 184,63,57 → 200,50,50).
 *     `keepIccProfile()` returns the stored values for 8-bit; 16-bit additionally needs
 *     `pipelineColourspace('rgb16').toColourspace('rgb16')`.
 *   16-bit, `.raw()` with no depth → every channel 255. The depth must always be stated.
 *
 * Those recipes live in DECODE below, and the test renders the finished PDF and compares numbers.
 *
 * How each kind is placed:
 *   JPG  — the file's bytes go into the PDF as they are (no re-compression, no quality loss).
 *          Exceptions decoded instead: an EXIF rotation (pdf-lib would place it sideways) and a
 *          CMYK JPEG without the Adobe marker (pdf-lib assumes Adobe's inverted CMYK and would
 *          print a negative).
 *   TIFF / PNG — decoded to the stored pixel values and written losslessly (Flate). TIFF pages
 *          become PDF pages. Transparency becomes a soft mask, never a black background.
 *   CMYK → DeviceCMYK: the numbers go straight to the plates, the way printers expect.
 *   RGB / Gray → the image's own ICC profile goes with it when it has one, so the colours LOOK
 *          the same as in Photoshop; without a profile, Device RGB/Gray.
 *
 * Page size = pixels ÷ dpi. An image that does not say its dpi is NOT guessed: inspection
 * reports dpi null and the dialog asks.
 */
import { promises as fsp } from 'fs'
import { promisify } from 'util'
import { deflate as deflateCb } from 'zlib'
import { extname } from 'path'
import type { PDFDocument } from 'pdf-lib'

const deflate = promisify(deflateCb)
const MM_PER_INCH = 25.4

export const IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.tif', '.tiff', '.png']
export const isImagePath = (p: string) => IMAGE_EXTENSIONS.includes(extname(p).toLowerCase())

type ColourKind = 'CMYK' | 'RGB' | 'Gray'

export interface ImagePageInfo {
  widthPx: number
  heightPx: number
}

export interface ImageInfo {
  ok: boolean
  pages: ImagePageInfo[]
  /** null = the file does not say; the user must choose. */
  dpi: number | null
  colour: ColourKind | null
  bits: 8 | 16
  hasAlpha: boolean
  error?: string
}

async function loadSharp() {
  return (await import('sharp')).default
}

function colourOf(space: string | undefined, channels: number, hasAlpha: boolean): ColourKind | null {
  const s = (space || '').toLowerCase()
  if (s === 'cmyk') return 'CMYK'
  if (s === 'srgb' || s === 'rgb' || s === 'rgb16' || s === 'scrgb') return 'RGB'
  if (s === 'b-w' || s === 'grey16') return 'Gray'
  // Palette PNGs report srgb; fall back on the channel count only for the plain cases.
  const c = channels - (hasAlpha ? 1 : 0)
  return c === 4 ? 'CMYK' : c === 3 ? 'RGB' : c === 1 ? 'Gray' : null
}

export async function inspectImage(path: string): Promise<ImageInfo> {
  const fail = (error: string): ImageInfo => ({ ok: false, pages: [], dpi: null, colour: null, bits: 8, hasAlpha: false, error })
  try {
    const sharp = await loadSharp()
    const meta = await sharp(path).metadata()
    const colour = colourOf(meta.space, meta.channels || 0, !!meta.hasAlpha)
    if (!colour) return fail(`Colour mode "${meta.space}" is not supported — save it as RGB, CMYK or Grayscale`)
    const bits: 8 | 16 = meta.depth === 'ushort' ? 16 : 8
    if (meta.depth && meta.depth !== 'uchar' && meta.depth !== 'ushort') {
      return fail(`${meta.depth} pixel depth is not supported — save it as 8 or 16 bit`)
    }
    const count = meta.pages && meta.pages > 1 ? meta.pages : 1
    const pages: ImagePageInfo[] = []
    for (let i = 0; i < count; i++) {
      const m = i === 0 && count === 1 ? meta : await sharp(path, { page: i }).metadata()
      let w = m.width || 0, h = m.pageHeight && count > 1 ? m.pageHeight : (m.height || 0)
      // A phone photo stored sideways with an EXIF turn: the page follows what people SEE.
      if (m.orientation && m.orientation >= 5) [w, h] = [h, w]
      pages.push({ widthPx: w, heightPx: h })
    }
    const dpi = meta.density && meta.density > 1 ? Math.round(meta.density * 100) / 100 : null
    return { ok: true, pages, dpi, colour, bits, hasAlpha: !!meta.hasAlpha }
  } catch (err: any) {
    return fail(`Cannot read this image (${err?.message || 'unknown error'})`)
  }
}

/** True when a JPEG carries Adobe's APP14 marker — the one that says CMYK is stored inverted. */
function hasAdobeMarker(buf: Buffer): boolean {
  let pos = 2
  while (pos + 4 <= buf.length && buf[pos] === 0xff) {
    const marker = buf[pos + 1]
    if (marker === 0xda || marker === 0xd9) return false
    if (marker >= 0xd0 && marker <= 0xd7) { pos += 2; continue }
    const len = buf.readUInt16BE(pos + 2)
    if (marker === 0xee && buf.toString('latin1', pos + 4, pos + 9) === 'Adobe') return true
    pos += 2 + len
  }
  return false
}

/** The decode recipes measured above. Returns stored pixel values, alpha split off. */
async function decodeExact(path: string, page: number, colour: ColourKind, bits: 8 | 16, rotate: boolean) {
  const sharp = await loadSharp()
  let s = sharp(path, { page })
  if (rotate) s = s.rotate()
  const depth = bits === 16 ? 'ushort' : 'uchar'
  if (colour === 'CMYK') s = s.pipelineColourspace('cmyk').toColourspace('cmyk')
  else if (colour === 'RGB') s = bits === 16 ? s.keepIccProfile().pipelineColourspace('rgb16').toColourspace('rgb16') : s.keepIccProfile()
  else s = bits === 16 ? s.keepIccProfile().pipelineColourspace('grey16').toColourspace('grey16') : s.keepIccProfile().toColourspace('b-w')
  const { data, info } = await s.raw({ depth }).toBuffer({ resolveWithObject: true })
  const colourCh = colour === 'CMYK' ? 4 : colour === 'RGB' ? 3 : 1
  if (info.channels !== colourCh && info.channels !== colourCh + 1) {
    throw new Error(`unexpected ${info.channels} channels for ${colour}`)
  }
  const bpp = bits === 16 ? 2 : 1
  const px = info.width * info.height
  let colourData: Buffer = data
  let alphaData: Buffer | null = null
  if (info.channels === colourCh + 1) {
    colourData = Buffer.alloc(px * colourCh * bpp)
    alphaData = Buffer.alloc(px * bpp)
    const stride = info.channels * bpp
    for (let i = 0; i < px; i++) {
      data.copy(colourData, i * colourCh * bpp, i * stride, i * stride + colourCh * bpp)
      data.copy(alphaData, i * bpp, i * stride + colourCh * bpp, (i + 1) * stride)
    }
    // A fully opaque alpha channel is not worth a mask.
    if (bits === 8 ? alphaData.every(v => v === 255) : isAllOpaque16(alphaData)) alphaData = null
  }
  // PDF stores 16-bit samples big-endian; sharp hands them over in machine (little-endian) order.
  if (bits === 16) {
    colourData = Buffer.from(colourData); colourData.swap16()
    if (alphaData) { alphaData = Buffer.from(alphaData); alphaData.swap16() }
  }
  return { width: info.width, height: info.height, colourData, alphaData }
}

function isAllOpaque16(a: Buffer): boolean {
  for (let i = 0; i + 1 < a.length; i += 2) if (a.readUInt16LE(i) !== 65535) return false
  return true
}

/** ICC header bytes 16–19 name the profile's colour space; it must match the image's. */
function iccMatches(icc: Buffer | undefined, colour: ColourKind): boolean {
  if (!icc || icc.length < 132) return false
  const sig = icc.toString('latin1', 16, 20)
  return (colour === 'RGB' && sig === 'RGB ') || (colour === 'Gray' && sig === 'GRAY')
}

async function placeImage(doc: PDFDocument, xobjectRef: any, widthPt: number, heightPt: number) {
  const { pushGraphicsState, popGraphicsState, concatTransformationMatrix, drawObject } = await import('pdf-lib')
  const page = doc.addPage([widthPt, heightPt])
  const name = page.node.newXObject('Im', xobjectRef)
  page.pushOperators(
    pushGraphicsState(),
    concatTransformationMatrix(widthPt, 0, 0, heightPt, 0, 0),
    drawObject(name),
    popGraphicsState(),
  )
}

/** Adds one PDF page per image page to `doc`. Returns how many pages were added. */
export async function addImagePages(doc: PDFDocument, path: string, dpi: number): Promise<number> {
  if (!(dpi > 0)) throw new Error('No dpi given for this image')
  const info = await inspectImage(path)
  if (!info.ok || !info.colour) throw new Error(info.error || 'Cannot read this image')
  const toPt = (px: number) => (px / dpi) * 72
  const ext = extname(path).toLowerCase()
  const sharp = await loadSharp()
  const meta = await sharp(path).metadata()
  const oriented = !!meta.orientation && meta.orientation !== 1

  // JPG: pass the file's own bytes through, unless it must be turned or is a non-Adobe CMYK.
  if ((ext === '.jpg' || ext === '.jpeg') && !oriented) {
    const bytes = await fsp.readFile(path)
    if (info.colour !== 'CMYK' || hasAdobeMarker(bytes)) {
      const img = await doc.embedJpg(bytes)
      const p = info.pages[0]
      const page = doc.addPage([toPt(p.widthPx), toPt(p.heightPx)])
      page.drawImage(img, { x: 0, y: 0, width: toPt(p.widthPx), height: toPt(p.heightPx) })
      return 1
    }
  }

  const { PDFRawStream, PDFName } = await import('pdf-lib')
  const ctx = doc.context
  let colourSpace: any = PDFName.of(info.colour === 'CMYK' ? 'DeviceCMYK' : info.colour === 'RGB' ? 'DeviceRGB' : 'DeviceGray')
  if (iccMatches(meta.icc, info.colour)) {
    const n = info.colour === 'RGB' ? 3 : 1
    const iccDict = ctx.obj({ N: n, Alternate: info.colour === 'RGB' ? 'DeviceRGB' : 'DeviceGray', Filter: 'FlateDecode' })
    const iccRef = ctx.register(PDFRawStream.of(iccDict, await deflate(meta.icc!)))
    colourSpace = ctx.obj([PDFName.of('ICCBased'), iccRef])
  }

  for (let i = 0; i < info.pages.length; i++) {
    const d = await decodeExact(path, i, info.colour, info.bits, oriented)
    const base: Record<string, any> = {
      Type: 'XObject', Subtype: 'Image', Width: d.width, Height: d.height,
      BitsPerComponent: info.bits, Filter: 'FlateDecode',
    }
    if (d.alphaData) {
      const maskDict = ctx.obj({ ...base, ColorSpace: 'DeviceGray' })
      base.SMask = ctx.register(PDFRawStream.of(maskDict, await deflate(d.alphaData)))
    }
    const dict = ctx.obj(base)
    dict.set(PDFName.of('ColorSpace'), colourSpace)
    const ref = ctx.register(PDFRawStream.of(dict, await deflate(d.colourData)))
    await placeImage(doc, ref, toPt(d.width), toPt(d.height))
  }
  return info.pages.length
}

export const pxToMm = (px: number, dpi: number) => Math.round((px / dpi) * MM_PER_INCH)
