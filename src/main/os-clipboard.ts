/**
 * Files copied in Windows Explorer (Ctrl+C / Ctrl+X) → pasted in PressKit (Ctrl+V).
 *
 * PressKit keeps its own clipboard for copies made inside it; Explorer's copies live on the Windows
 * clipboard as a file list, which Electron can only half read:
 *   - `availableFormats()` reports 'text/uri-list' when files are on it — cheap, used to decide;
 *   - `readBuffer('FileNameW')` gives the FIRST file only — used as a fingerprint, never as the list;
 *   - the full list comes from PowerShell `Get-Clipboard -Format FileDropList` (~0.5 s, only on paste);
 *   - 'Preferred DropEffect' (a named format, readable directly) says cut (2) or copy (1/5).
 * Measured 07/12/2026 with Electron's own binary.
 */
import { clipboard, type IpcMain } from 'electron'
import { execFile } from 'child_process'

export interface OsClipboardState {
  hasFiles: boolean
  /** Changes whenever a different set of files is put on the clipboard; '' when none. */
  stamp: string
}

export function osClipboardState(): OsClipboardState {
  const hasFiles = clipboard.availableFormats().includes('text/uri-list')
  if (!hasFiles) return { hasFiles, stamp: '' }
  return { hasFiles, stamp: clipboard.readBuffer('FileNameW').toString('hex') + ':' + clipboard.readBuffer('Preferred DropEffect').toString('hex') }
}

function readFileList(): Promise<string[]> {
  const script =
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;" +
    "Get-Clipboard -Format FileDropList | ForEach-Object { $_.FullName }"
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-STA', '-Command', script],
      { encoding: 'utf8', windowsHide: true, timeout: 15000 },
      (err, stdout) => {
        if (err) return reject(err)
        resolve(stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean))
      }
    )
  })
}

export async function osClipboardReadFiles(): Promise<{ paths: string[]; mode: 'copy' | 'cut' }> {
  if (!osClipboardState().hasFiles) return { paths: [], mode: 'copy' }
  const effect = clipboard.readBuffer('Preferred DropEffect')
  const mode = effect.length >= 1 && (effect[0] & 2) && !(effect[0] & 1) ? 'cut' : 'copy'
  let paths = await readFileList().catch(() => [] as string[])
  if (paths.length === 0) {
    // PowerShell unavailable: fall back to the one file Electron can read.
    const first = clipboard.readBuffer('FileNameW').toString('utf16le').replace(/\0+$/, '')
    if (first) paths = [first]
  }
  return { paths, mode }
}

export function registerOsClipboardHandlers(ipcMain: IpcMain): void {
  ipcMain.handle('osClipboard:state', () => osClipboardState())
  ipcMain.handle('osClipboard:readFiles', () => osClipboardReadFiles())
  // After a cut is pasted, Explorer empties the clipboard so the files are not "moved" twice; so do we.
  ipcMain.handle('osClipboard:clear', () => clipboard.clear())
}
