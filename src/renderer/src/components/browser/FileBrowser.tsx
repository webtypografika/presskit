import { useState, useRef, useEffect } from 'react'
import { useAppStore } from '@/stores/app-store'
import { useDialogStore } from '@/stores/dialog-store'
import { useShallow } from 'zustand/react/shallow'
import { FileGrid } from './FileGrid'
import type { FileEntry } from '@/lib/file-types'
import { Loader2, Link2, X, CheckCircle, FolderPlus, Clipboard } from 'lucide-react'

export function FileBrowser() {
  const files = useAppStore(s => s.files)
  const loading = useAppStore(s => s.loading)
  const viewMode = useAppStore(s => s.viewMode)
  const selectedFile = useAppStore(s => s.selectedFile)
  const pickFileMode = useAppStore(s => s.pickFileMode)
  const pickedFiles = useAppStore(s => s.pickedFiles)
  const picksFilter = useAppStore(s => s.picksFilter)
  const selectFile = useAppStore(s => s.selectFile)
  const navigateTo = useAppStore(s => s.navigateTo)
  const pickBasket = useAppStore(s => s.pickBasket)
  const selectFileRange = useAppStore(s => s.selectFileRange)
  const currentPath = useAppStore(s => s.currentPath)
  const [linking, setLinking] = useState(false)
  const [linked, setLinked] = useState(false)

  // PressCal "many files at once" (multi=1). The files go into a BASKET, not the selection:
  // George, 07/12 — Ctrl was needed, and moving to another folder lost what he had picked, so
  // files from two folders could not be sent together. A plain click puts a file in or takes it
  // out, Shift adds a range, and the basket stays while he moves between folders. The banner
  // says how many, from how many folders, and lists them with a × each.
  const multi = !!pickFileMode?.multi
  const multiPicks = pickBasket
  const basketFolders = new Set(pickBasket.map(f => f.path.slice(0, Math.max(f.path.lastIndexOf('/'), f.path.lastIndexOf('\\'))))).size

  const pickToBasket = (list: FileEntry[], mode: 'toggle' | 'add') => {
    const cur = useAppStore.getState().pickBasket
    let next: FileEntry[]
    if (mode === 'toggle' && list.length === 1 && cur.some(f => f.path === list[0].path)) {
      next = cur.filter(f => f.path !== list[0].path)
    } else {
      next = [...cur, ...list.filter(f => !cur.some(c => c.path === f.path))]
    }
    useAppStore.setState({ pickBasket: next })
  }

  // The grid highlights its selection — so in a multi-pick the selection IS the part of the
  // basket that sits in this folder, re-applied after every move (moving clears the selection).
  useEffect(() => {
    if (!multi) return
    const here = new Set(files.map(f => f.path))
    selectFileRange(pickBasket.filter(f => here.has(f.path)))
  }, [multi, pickBasket, files, currentPath, selectFileRange])

  const endPick = () => useAppStore.setState({ pickFileMode: null, pickBasket: [] })

  const handlePickMany = async (list: any[]) => {
    if (!pickFileMode || list.length === 0) return
    setLinking(true)
    try {
      const gangIdx = parseInt(pickFileMode.itemId.split(':')[1])
      await window.api.presscal.postToApi('/gang-pick', {
        quoteId: pickFileMode.quoteId,
        gangIdx,
        files: list.map(f => ({ filePath: f.path, fileName: f.name || f.path.split(/[/\\]/).pop() || 'file.pdf' })),
      })
      setLinked(true)
      setTimeout(() => {
        endPick()
        setLinked(false)
      }, 1500)
    } catch (e) {
      console.error('Link files error:', e)
      const msg = (e as any)?.message || String(e) || 'Unknown error'
      useDialogStore.getState().showAlert(`Failed to link files:\n\n${msg}\n\nCheck the PressCal settings (URL & API key).`)
    } finally {
      setLinking(false)
    }
  }

  const handlePickFile = async (file: any) => {
    if (!pickFileMode || file.isDirectory) return
    setLinking(true)
    try {
      const isGang = pickFileMode.itemId.startsWith('gang:')
      if (isGang) {
        // Gang job pick — POST file path to gang-pick endpoint
        const gangIdx = parseInt(pickFileMode.itemId.split(':')[1])
        await window.api.presscal.postToApi('/gang-pick', {
          quoteId: pickFileMode.quoteId,
          gangIdx,
          filePath: file.path,
          fileName: file.name || file.path.split(/[/\\]/).pop() || 'file.pdf',
        })
      } else {
        await window.api.presscal.linkFileToItem(pickFileMode.quoteId, pickFileMode.itemId, file.path)
      }
      setLinked(true)

      // PressCal auto-refreshes via polling

      setTimeout(() => {
        endPick()
        setLinked(false)
      }, 1500)
    } catch (e) {
      console.error('Link file error:', e)
      const msg = (e as any)?.message || String(e) || 'Unknown error'
      useDialogStore.getState().showAlert(`Failed to link file:\n\n${msg}\n\nCheck the PressCal settings (URL & API key).`)
    } finally {
      setLinking(false)
    }
  }

  if (loading) {
    return (
      <div className="h-full flex items-center justify-center text-text-muted">
        <Loader2 size={24} className="animate-spin" />
      </div>
    )
  }

  if (files.length === 0) {
    return <EmptyFolderView />
  }

  return (
    <div className="h-full flex flex-col">
      {/* Pick file mode banner */}
      {pickFileMode && (
        <div style={{
          padding: '10px 16px', display: 'flex', alignItems: 'center', gap: 10,
          background: linked ? 'rgba(34,197,94,0.1)' : 'rgba(110,200,200,0.1)',
          borderBottom: `1px solid ${linked ? 'rgba(34,197,94,0.3)' : 'rgba(110,200,200,0.3)'}`,
          flexShrink: 0,
        }}>
          {linked ? (
            <>
              <CheckCircle size={16} style={{ color: '#22c55e' }} />
              <span style={{ fontSize: 13, color: '#22c55e', fontWeight: 600, flex: 1 }}>File linked!</span>
            </>
          ) : linking ? (
            <>
              <Loader2 size={16} className="animate-spin" style={{ color: 'var(--th-accent)' }} />
              <span style={{ fontSize: 13, color: 'var(--th-accent)', flex: 1 }}>Linking...</span>
            </>
          ) : (
            <>
              <Link2 size={16} style={{ color: 'var(--th-accent)' }} />
              <span style={{ fontSize: 13, color: 'var(--th-accent)', fontWeight: 600, flex: 1 }}>
                {multi
                  ? (multiPicks.length
                      ? `${multiPicks.length} file${multiPicks.length === 1 ? '' : 's'} from ${basketFolders} folder${basketFolders === 1 ? '' : 's'} — click to add or remove, other folders too`
                      : 'Click the files to add them (Shift for a range) — you can move to other folders, they stay picked')
                  : 'Select a file to link to a quote item'}
              </span>
              {multi && (
                <button
                  onClick={() => handlePickMany(multiPicks)}
                  disabled={multiPicks.length === 0}
                  title={multiPicks.length === 0 ? 'Select at least one file first' : undefined}
                  style={{
                    border: '1px solid var(--th-accent)', borderRadius: 6, padding: '4px 12px',
                    background: multiPicks.length ? 'var(--th-accent)' : 'transparent',
                    color: multiPicks.length ? '#fff' : 'var(--th-accent)',
                    fontSize: 12, fontWeight: 700,
                    cursor: multiPicks.length ? 'pointer' : 'not-allowed', opacity: multiPicks.length ? 1 : 0.6,
                  }}
                >
                  Link {multiPicks.length || ''} file{multiPicks.length === 1 ? '' : 's'}
                </button>
              )}
              <button
                onClick={() => endPick()}
                style={{ border: 'none', background: 'transparent', color: 'var(--th-accent)', cursor: 'pointer' }}
              >
                <X size={16} />
              </button>
            </>
          )}
        </div>
      )}
      {pickFileMode && multi && !linked && !linking && multiPicks.length > 0 && (
        <div style={{
          padding: '6px 16px 8px', display: 'flex', flexWrap: 'wrap', gap: 6, maxHeight: 96, overflowY: 'auto',
          background: 'rgba(110,200,200,0.06)', borderBottom: '1px solid rgba(110,200,200,0.2)', flexShrink: 0,
        }}>
          {multiPicks.map(f => (
            <span key={f.path} title={f.path} style={{
              display: 'inline-flex', alignItems: 'center', gap: 4, padding: '2px 4px 2px 8px', borderRadius: 5,
              border: '1px solid rgba(110,200,200,0.35)', fontSize: 11, color: 'var(--th-accent)', maxWidth: 220,
            }}>
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.name}</span>
              <button onClick={() => pickToBasket([f], 'toggle')} title="Remove"
                style={{ border: 'none', background: 'transparent', color: 'var(--th-accent)', cursor: 'pointer', padding: 0, display: 'flex' }}>
                <X size={12} />
              </button>
            </span>
          ))}
        </div>
      )}

      <div className="flex-1 overflow-hidden">
        <FileGrid
          files={picksFilter === 'all' ? files : files.filter(f => {
            if (f.isDirectory) return true // always show folders
            const isPicked = pickedFiles.has(f.name)
            return picksFilter === 'picked' ? isPicked : !isPicked
          })}
          viewMode={viewMode}
          selectedFile={selectedFile}
          onPickClick={pickFileMode && multi ? pickToBasket : undefined}
          onSelect={(file) => {
            if (pickFileMode && !multi && !file.isDirectory) {
              handlePickFile(file)
            } else {
              selectFile(file)
            }
          }}
          onOpen={(file) => {
            if (file.isDirectory) {
              navigateTo(file.path)
            } else if (pickFileMode && multi) {
              // A double-click is two clicks (in, out) and then this: it ends with the file IN.
              pickToBasket([file], 'add')
            } else if (pickFileMode) {
              handlePickFile(file)
            } else {
              // Open native-edit files (Adobe etc.) in default app on double-click
              const nativeExts = new Set(['.ai', '.psd', '.indd', '.eps', '.svg', '.docx', '.xlsx', '.pptx'])
              if (nativeExts.has(file.extension?.toLowerCase() || '')) {
                window.api.shell.openPath(file.path)
              } else {
                selectFile(file)
              }
            }
          }}
        />
      </div>
    </div>
  )
}

function EmptyFolderView() {
  const clipboard = useAppStore(s => s.clipboard || s.osClipboardHasFiles)
  const newFolderPending = useAppStore(s => s.newFolderPending)
  const { pasteFiles, requestNewFolder, clearNewFolder, createNewFolder } = useAppStore(useShallow(s => ({
    pasteFiles: s.pasteFiles,
    requestNewFolder: s.requestNewFolder,
    clearNewFolder: s.clearNewFolder,
    createNewFolder: s.createNewFolder,
  })))
  const [bgCtx, setBgCtx] = useState<{ x: number; y: number } | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!bgCtx) return
    const handleClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setBgCtx(null)
    }
    const handleKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setBgCtx(null) }
    document.addEventListener('mousedown', handleClick)
    document.addEventListener('keydown', handleKey)
    return () => {
      document.removeEventListener('mousedown', handleClick)
      document.removeEventListener('keydown', handleKey)
    }
  }, [bgCtx])

  const handleExternalDrop = async (e: React.DragEvent) => {
    e.preventDefault()
    const { currentPath } = useAppStore.getState()
    if (!currentPath) return
    if (e.dataTransfer.files.length > 0) {
      const paths = Array.from(e.dataTransfer.files).map(f => window.api.fs.getFilePath(f)).filter(Boolean)
      if (paths.length > 0) {
        await window.api.fs.copy(paths, currentPath)
        useAppStore.getState().refreshDirectory()
      }
    }
  }

  return (
    <div
      className="h-full flex items-center justify-center text-text-muted text-sm"
      onContextMenu={(e) => {
        e.preventDefault()
        setBgCtx({ x: e.clientX, y: e.clientY })
      }}
      onDrop={handleExternalDrop}
      onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy' }}
    >
      {newFolderPending ? (
        <NewFolderInline onSubmit={createNewFolder} onCancel={clearNewFolder} />
      ) : (
        'Empty folder'
      )}

      {bgCtx && (
        <div
          ref={menuRef}
          className="fixed z-50 bg-bg-tertiary border border-border rounded-lg shadow-xl"
          style={{ left: bgCtx.x, top: bgCtx.y, minWidth: 180, padding: 6 }}
        >
          {clipboard && (
            <button
              className="w-full flex items-center text-left hover:bg-bg-hover transition-colors text-text-secondary"
              style={{ gap: 10, padding: '7px 12px', fontSize: 12, borderRadius: 4 }}
              onClick={() => { setBgCtx(null); pasteFiles() }}
            >
              <Clipboard size={13} />
              <span style={{ flex: 1 }}>Paste</span>
              <span style={{ fontSize: 10, color: 'var(--th-text-muted)', opacity: 0.6 }}>Ctrl+V</span>
            </button>
          )}
          <button
            className="w-full flex items-center text-left hover:bg-bg-hover transition-colors text-text-secondary"
            style={{ gap: 10, padding: '7px 12px', fontSize: 12, borderRadius: 4 }}
            onClick={() => { setBgCtx(null); requestNewFolder() }}
          >
            <FolderPlus size={13} />
            New Folder
          </button>
        </div>
      )}
    </div>
  )
}

function NewFolderInline({ onSubmit, onCancel }: { onSubmit: (name: string) => void; onCancel: () => void }) {
  const inputRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    setTimeout(() => { inputRef.current?.focus(); inputRef.current?.select() }, 50)
  }, [])
  return (
    <div className="flex items-center gap-2" style={{ padding: '8px 20px' }}>
      <FolderPlus size={16} color="var(--th-accent)" />
      <input
        ref={inputRef}
        defaultValue="New Folder"
        onKeyDown={(e) => {
          if (e.key === 'Enter') onSubmit(inputRef.current?.value || '')
          if (e.key === 'Escape') onCancel()
        }}
        onBlur={() => onSubmit(inputRef.current?.value || '')}
        style={{
          width: 200, border: '1px solid var(--th-accent)', borderRadius: 4,
          padding: '4px 8px', fontSize: 12, outline: 'none',
          background: 'var(--th-bg-primary)', color: 'var(--th-text-primary)',
        }}
      />
    </div>
  )
}
