import { create } from 'zustand'
import type { FileEntry, FileMetadata, PreviewResult, PreflightReport } from '../lib/file-types'
import { useDialogStore } from './dialog-store'

export type ViewMode = 'grid' | 'list'
export type Source = 'local' | 'dropbox'
export type Theme = 'dark' | 'light'
export type InspectorTab = 'metadata' | 'preflight' | 'presscal' | 'tools'

export interface Tab {
  id: string
  label: string
  currentPath: string
  pathHistory: string[]
  historyIndex: number
  source: Source
  files: FileEntry[]
  selectedFile: FileEntry | null
  selectedFiles: FileEntry[]
  loading: boolean
  preview: PreviewResult | null
  previewLoading: boolean
  metadata: FileMetadata | null
  preflight: PreflightReport | null
  metadataLoading: boolean
  preflightLoading: boolean
}

function createTab(path = '', source: Source = 'local'): Tab {
  return {
    id: crypto.randomUUID(),
    label: path.split(/[/\\]/).pop() || path || 'New Tab',
    currentPath: path,
    pathHistory: [],
    historyIndex: -1,
    source,
    files: [],
    selectedFile: null,
    selectedFiles: [],
    loading: false,
    preview: null,
    previewLoading: false,
    metadata: null,
    preflight: null,
    metadataLoading: false,
    preflightLoading: false,
  }
}

interface AppState {
  // Tabs
  tabs: Tab[]
  activeTabId: string

  // Mirrored from active tab (for backward compatibility)
  currentPath: string
  pathHistory: string[]
  historyIndex: number
  source: Source
  files: FileEntry[]
  selectedFile: FileEntry | null
  selectedFiles: FileEntry[]
  loading: boolean
  preview: PreviewResult | null
  previewLoading: boolean
  metadata: FileMetadata | null
  preflight: PreflightReport | null
  metadataLoading: boolean
  preflightLoading: boolean

  // Theme
  theme: Theme
  setTheme: (theme: Theme) => void

  // UI state (shared across tabs)
  viewMode: ViewMode
  thumbnailSize: number
  inspectorTab: InspectorTab
  previewOpen: boolean
  fullscreenPreview: boolean
  showSidebar: boolean
  showInspector: boolean
  sidebarWidth: number
  inspectorWidth: number

  // PressCal connection
  presscalConnected: boolean
  presscalOrgName: string
  lastCustomerEmail: string
  // All known email options for the currently detected customer. First
  // entry is usually the company email; the rest are individual contacts.
  // Populated by the folder → customer autofill logic in App.tsx.
  lastCustomerEmailOptions: Array<{ label: string; email: string; kind: 'company' | 'contact' }>
  pickFileMode: { quoteId: string; itemId: string; multi?: boolean } | null
  /** Multi-pick "basket": the files gathered for PressCal so far. Survives moving between
   *  folders (the grid selection does not); emptied when a pick starts or ends. */
  pickBasket: FileEntry[]
  attachmentQuoteId: string
  emailDetectSeq: number  // bump to force email-autofill re-run
  detectedCustomer: { id: string; name: string; company: string | null; email: string | null } | null
  detectedQuote: { id: string; number: string; status: string; title: string | null; customerName: string | null } | null

  // Dropbox connection
  dropboxConnected: boolean
  dropboxName: string

  // Tab actions
  addTab: (path?: string) => void
  closeTab: (id: string) => void
  setActiveTab: (id: string) => void

  // Navigation actions
  loadSettings: () => Promise<void>
  navigateTo: (path: string) => Promise<void>
  navigateBack: () => void
  navigateForward: () => void
  navigateUp: () => void
  selectFile: (file: FileEntry | null) => void
  toggleFileSelection: (file: FileEntry) => void
  clearSelection: () => void
  selectFileRange: (files: FileEntry[]) => void
  setViewMode: (mode: ViewMode) => void
  setThumbnailSize: (size: number) => void
  setSource: (source: Source) => void
  setInspectorTab: (tab: InspectorTab) => void
  togglePreview: () => void
  setShowSidebar: (show: boolean) => void
  setShowInspector: (show: boolean) => void
  setSidebarWidth: (width: number) => void
  setInspectorWidth: (width: number) => void
  refreshDirectory: () => Promise<void>
  runPreflight: () => Promise<void>

  // Clipboard
  /** osStamp: what the Windows clipboard held when this copy was made — a different stamp at paste
   *  time means files were copied in Explorer afterwards, and those win. */
  clipboard: { files: FileEntry[]; mode: 'copy' | 'cut'; osStamp?: string } | null
  /** Files copied in Windows Explorer are waiting on the Windows clipboard (refreshed on focus / right-click). */
  osClipboardHasFiles: boolean
  refreshOsClipboard: () => Promise<void>
  copyFiles: () => void
  cutFiles: () => void
  pasteFiles: () => Promise<void>
  selectAll: () => void

  // New folder
  newFolderPending: boolean
  requestNewFolder: () => void
  clearNewFolder: () => void
  createNewFolder: (name: string) => Promise<void>

  // Convert dialog trigger (set by context menu, consumed by Toolbar)
  convertRequested: boolean
  requestConvert: () => void
  clearConvertRequest: () => void

  // Combine-PDFs dialog trigger (set by context menu, consumed by Toolbar)
  mergeRequest: { paths: string[]; skipped: number; intent: 'convert' | 'combine' } | null
  requestMerge: (paths: string[], skipped: number, intent?: 'convert' | 'combine') => void
  clearMergeRequest: () => void

  // Picks
  pickedFiles: Set<string>  // set of filenames (not paths)
  picksFilter: 'all' | 'picked' | 'unpicked'
  loadPicks: () => Promise<void>
  togglePick: (fileName: string) => Promise<void>
  togglePickSelected: () => Promise<void>
  clearPicks: () => Promise<void>
  setPicksFilter: (filter: 'all' | 'picked' | 'unpicked') => void
}

// Debounce timers for settings that change rapidly (e.g. during drag-resize)
let _sidebarTimer: ReturnType<typeof setTimeout> | undefined
let _inspectorTimer: ReturnType<typeof setTimeout> | undefined
// Debounce search indexing — scanning dirs blocks the main thread
let _searchAddTimer: ReturnType<typeof setTimeout> | undefined
// Monotonic counter to cancel stale metadata/preview loads on rapid file clicks
let _selectSeq = 0

export const useAppStore = create<AppState>((set, get) => {
  // Helper: update active tab and mirror to top-level
  const updateActiveTab = (patch: Partial<Tab>) => {
    const { tabs, activeTabId } = get()
    const newTabs = tabs.map(t => t.id === activeTabId ? { ...t, ...patch } : t)
    const activeTab = newTabs.find(t => t.id === activeTabId)!
    set({
      tabs: newTabs,
      // Mirror active tab to top-level
      currentPath: activeTab.currentPath,
      pathHistory: activeTab.pathHistory,
      historyIndex: activeTab.historyIndex,
      source: activeTab.source,
      files: activeTab.files,
      selectedFile: activeTab.selectedFile,
      selectedFiles: activeTab.selectedFiles,
      loading: activeTab.loading,
      preview: activeTab.preview,
      previewLoading: activeTab.previewLoading,
      metadata: activeTab.metadata,
      preflight: activeTab.preflight,
      metadataLoading: activeTab.metadataLoading,
      preflightLoading: activeTab.preflightLoading,
    })
  }

  const syncTabToTopLevel = (tab: Tab) => ({
    currentPath: tab.currentPath,
    pathHistory: tab.pathHistory,
    historyIndex: tab.historyIndex,
    source: tab.source,
    files: tab.files,
    selectedFile: tab.selectedFile,
    selectedFiles: tab.selectedFiles,
    loading: tab.loading,
    preview: tab.preview,
    previewLoading: tab.previewLoading,
    metadata: tab.metadata,
    preflight: tab.preflight,
    metadataLoading: tab.metadataLoading,
    preflightLoading: tab.preflightLoading,
  })

  const initialTab = createTab()

  return {
    // Tabs
    tabs: [initialTab],
    activeTabId: initialTab.id,

    // Mirrored state
    currentPath: '',
    pathHistory: [],
    historyIndex: -1,
    source: 'local',
    files: [],
    selectedFile: null,
    selectedFiles: [],
    loading: false,
    preview: null,
    previewLoading: false,
    metadata: null,
    preflight: null,
    metadataLoading: false,
    preflightLoading: false,

    // Theme
    theme: 'light' as Theme,
    setTheme: (theme) => {
      set({ theme })
      document.documentElement.setAttribute('data-theme', theme)
      document.body.style.background = theme === 'light' ? '#e4e8ee' : '#0a0e1a'
      document.body.style.color = theme === 'light' ? '#0f172a' : '#e2e8f0'
      localStorage.setItem('presskit-theme', theme)
      window.api.settings.set('ui.theme', theme)
      window.api.theme.update(theme)
    },

    // UI state
    viewMode: 'grid',
    thumbnailSize: 128,
    inspectorTab: 'metadata',
    previewOpen: false,
    fullscreenPreview: false,
    showSidebar: true,
    showInspector: true,
    sidebarWidth: 280,
    inspectorWidth: 320,
    presscalConnected: false,
    presscalOrgName: '',
    lastCustomerEmail: '',
    lastCustomerEmailOptions: [],
    pickFileMode: null,
    pickBasket: [],
    attachmentQuoteId: '',
    emailDetectSeq: 0,
    detectedCustomer: null,
    detectedQuote: null,
    dropboxConnected: false,
    dropboxName: '',

    // Tab actions
    addTab: (path?: string) => {
      const { source } = get()
      const tab = createTab(path || '', source)
      const { tabs } = get()
      set({ tabs: [...tabs, tab], activeTabId: tab.id, ...syncTabToTopLevel(tab) })
      if (path) {
        get().navigateTo(path)
      } else {
        // Navigate to default
        if (source === 'local') {
          window.api.fs.getDrives().then(drives => get().navigateTo(drives[0] || 'C:\\'))
        } else {
          get().navigateTo('')
        }
      }
    },

    closeTab: (id: string) => {
      const { tabs, activeTabId } = get()
      if (tabs.length <= 1) return // Don't close last tab

      const idx = tabs.findIndex(t => t.id === id)
      const newTabs = tabs.filter(t => t.id !== id)

      if (id === activeTabId) {
        // Activate adjacent tab
        const newIdx = Math.min(idx, newTabs.length - 1)
        const newActive = newTabs[newIdx]
        set({ tabs: newTabs, activeTabId: newActive.id, ...syncTabToTopLevel(newActive) })
      } else {
        set({ tabs: newTabs })
      }
    },

    setActiveTab: (id: string) => {
      const { tabs } = get()
      const tab = tabs.find(t => t.id === id)
      if (tab) {
        set({ activeTabId: id, ...syncTabToTopLevel(tab) })
      }
    },

    // Settings
    loadSettings: async () => {
      try {
        const settings = await window.api.settings.getAll()
        const drives = await window.api.fs.getDrives()
        const defaultPath = drives[0] || 'C:\\'

        const [presscalStatus, dropboxStatus] = await Promise.all([
          window.api.presscal.status().catch(() => ({ connected: false })),
          window.api.dropbox.status().catch(() => ({ connected: false }))
        ])

        const savedTheme = (settings['ui.theme'] as Theme) || 'light'
        document.documentElement.setAttribute('data-theme', savedTheme)
        document.body.style.background = savedTheme === 'light' ? '#e4e8ee' : '#0a0e1a'
        document.body.style.color = savedTheme === 'light' ? '#0f172a' : '#e2e8f0'
        localStorage.setItem('presskit-theme', savedTheme)

        set({
          theme: savedTheme,
          viewMode: (settings['ui.viewMode'] as ViewMode) || 'grid',
          thumbnailSize: (settings['ui.thumbnailSize'] as number) || 128,
          sidebarWidth: (settings['ui.sidebarWidth'] as number) || 280,
          inspectorWidth: Math.max(320, (settings['ui.inspectorWidth'] as number) || 320),
          previewOpen: settings['ui.previewOpen'] === true,
          showSidebar: settings['ui.showSidebar'] !== false,
          showInspector: settings['ui.showInspector'] !== false,
          presscalConnected: presscalStatus.connected,
          presscalOrgName: (presscalStatus as any).orgName || '',
          dropboxConnected: dropboxStatus.connected,
          dropboxName: (dropboxStatus as any).name || ''
        })

        const recent = (settings['paths.recent'] as string[]) || []
        const startPath = recent[0] || defaultPath
        await get().navigateTo(startPath)
      } catch (err) {
        console.error('loadSettings error:', err)
        try {
          const drives = await window.api.fs.getDrives()
          await get().navigateTo(drives[0] || 'C:\\')
        } catch {
          await get().navigateTo('C:\\')
        }
      }
    },

    navigateTo: async (path: string) => {
      const { activeTabId } = get()
      const tab = get().tabs.find(t => t.id === activeTabId)
      if (!tab) return
      const { source } = tab

      updateActiveTab({
        loading: true, selectedFile: null, selectedFiles: [],
        preview: null, metadata: null, preflight: null
      })

      try {
        let files: FileEntry[]
        if (source === 'local') {
          files = await window.api.fs.listDirectory(path)
          window.api.settings.addRecentPath(path)
          // Index visited directory for search (debounced — scanning dirs
          // does stat() on every file + subdirs, blocking the main thread)
          clearTimeout(_searchAddTimer)
          _searchAddTimer = setTimeout(() => {
            window.api.search.addPath(path).catch(() => {})
          }, 2000)
        } else {
          const entries = await window.api.dropbox.listFolder(path)
          files = entries.map((e: any) => ({
            name: e.name,
            path: e.path,
            isDirectory: e.isDirectory,
            size: e.size,
            modified: e.modified || '',
            created: '',
            extension: e.isDirectory ? '' : ('.' + e.name.split('.').pop()?.toLowerCase()),
            type: e.isDirectory ? 'folder' : 'unknown'
          }))
        }

        // Check if still the active tab
        if (get().activeTabId !== activeTabId) return

        const currentTab = get().tabs.find(t => t.id === activeTabId)!
        const newHistory = currentTab.pathHistory.slice(0, currentTab.historyIndex + 1)
        if (currentTab.currentPath !== path) {
          newHistory.push(path)
        }

        updateActiveTab({
          currentPath: path,
          label: path.split(/[/\\]/).pop() || path || 'New Tab',
          files,
          loading: false,
          pathHistory: newHistory,
          historyIndex: newHistory.length - 1
        })

        // Load picks for this directory
        if (source === 'local' && path) {
          get().loadPicks()
        }

        // Start watching this directory
        if (source === 'local' && path) {
          window.api.fs.watch(path)
        }
      } catch {
        if (get().activeTabId === activeTabId) {
          updateActiveTab({ files: [], loading: false })
        }
      }
    },

    navigateBack: () => {
      const tab = get().tabs.find(t => t.id === get().activeTabId)
      if (!tab || tab.historyIndex <= 0) return
      const prevPath = tab.pathHistory[tab.historyIndex - 1]
      updateActiveTab({ historyIndex: tab.historyIndex - 1 })
      get().navigateTo(prevPath)
    },

    navigateForward: () => {
      const tab = get().tabs.find(t => t.id === get().activeTabId)
      if (!tab || tab.historyIndex >= tab.pathHistory.length - 1) return
      const nextPath = tab.pathHistory[tab.historyIndex + 1]
      updateActiveTab({ historyIndex: tab.historyIndex + 1 })
      get().navigateTo(nextPath)
    },

    navigateUp: () => {
      const tab = get().tabs.find(t => t.id === get().activeTabId)
      if (!tab) return
      if (tab.source === 'local') {
        const parts = tab.currentPath.replace(/\\/g, '/').split('/')
        parts.pop()
        const parent = parts.join('/') || parts[0] + '/'
        if (parent !== tab.currentPath) {
          get().navigateTo(parent)
        }
      } else {
        const parts = tab.currentPath.split('/')
        parts.pop()
        get().navigateTo(parts.join('/') || '')
      }
    },

    selectFile: (file) => {
      if (!file || file.isDirectory) {
        updateActiveTab({ selectedFile: file, preview: null, metadata: null, preflight: null })
        return
      }

      const { previewOpen } = get()
      updateActiveTab({
        selectedFile: file, preview: null, metadata: null, preflight: null,
        previewLoading: previewOpen, metadataLoading: true
      })

      // Bump sequence so stale responses from rapid clicks are discarded
      const seq = ++_selectSeq
      const { activeTabId } = get()
      const isStale = () => _selectSeq !== seq || get().activeTabId !== activeTabId

      if (previewOpen) {
        console.log('[selectFile] requesting preview:full for', file.path, 'seq:', seq)
        window.api.preview.full(file.path)
          .then(preview => {
            console.log('[selectFile] preview result:', preview?.type, 'stale:', isStale(), 'dataLen:', preview?.data?.length)
            if (!isStale()) updateActiveTab({ preview, previewLoading: false })
          })
          .catch((err) => {
            console.error('[selectFile] preview FAILED:', err)
            if (!isStale()) updateActiveTab({ previewLoading: false })
          })
      } else {
        console.log('[selectFile] preview panel closed, skipping preview:full')
      }

      window.api.fs.getMetadata(file.path)
        .then(metadata => {
          if (!isStale()) updateActiveTab({ metadata, metadataLoading: false })
        })
        .catch(() => {
          if (!isStale()) updateActiveTab({ metadataLoading: false })
        })
    },

    toggleFileSelection: (file) => {
      const tab = get().tabs.find(t => t.id === get().activeTabId)
      if (!tab) return
      const exists = tab.selectedFiles.some(f => f.path === file.path)
      if (exists) {
        updateActiveTab({ selectedFiles: tab.selectedFiles.filter(f => f.path !== file.path) })
      } else {
        updateActiveTab({ selectedFiles: [...tab.selectedFiles, file] })
      }
    },

    clearSelection: () => updateActiveTab({ selectedFiles: [] }),

    selectFileRange: (files: FileEntry[]) => {
      updateActiveTab({ selectedFiles: files })
    },

    togglePreview: () => {
      const { previewOpen } = get()
      const newOpen = !previewOpen
      set({ previewOpen: newOpen })
      window.api.settings.set('ui.previewOpen', newOpen)

      const tab = get().tabs.find(t => t.id === get().activeTabId)
      if (newOpen && tab?.selectedFile && !tab.selectedFile.isDirectory) {
        updateActiveTab({ previewLoading: true })
        window.api.preview.full(tab.selectedFile.path)
          .then(preview => updateActiveTab({ preview, previewLoading: false }))
          .catch(() => updateActiveTab({ previewLoading: false }))
      }
      if (!newOpen) {
        updateActiveTab({ preview: null, previewLoading: false })
      }
    },

    setShowSidebar: (show) => {
      set({ showSidebar: show })
      window.api.settings.set('ui.showSidebar', show)
    },

    setShowInspector: (show) => {
      set({ showInspector: show })
      window.api.settings.set('ui.showInspector', show)
    },

    setViewMode: (mode) => {
      set({ viewMode: mode })
      window.api.settings.set('ui.viewMode', mode)
    },

    setThumbnailSize: (size) => {
      set({ thumbnailSize: size })
      window.api.settings.set('ui.thumbnailSize', size)
    },

    setSource: (source) => {
      updateActiveTab({ source, currentPath: '', files: [], selectedFile: null })
      if (source === 'dropbox') {
        get().navigateTo('')
      } else {
        window.api.fs.getDrives().then(drives => get().navigateTo(drives[0] || 'C:\\'))
      }
    },

    setInspectorTab: (tab) => set({ inspectorTab: tab }),

    setSidebarWidth: (width) => {
      set({ sidebarWidth: width })
      clearTimeout(_sidebarTimer)
      _sidebarTimer = setTimeout(() => window.api.settings.set('ui.sidebarWidth', width), 300)
    },

    setInspectorWidth: (width) => {
      set({ inspectorWidth: width })
      clearTimeout(_inspectorTimer)
      _inspectorTimer = setTimeout(() => window.api.settings.set('ui.inspectorWidth', width), 300)
    },

    refreshDirectory: async () => {
      const tab = get().tabs.find(t => t.id === get().activeTabId)
      if (!tab) return
      const { activeTabId } = get()
      const prevSelected = tab.selectedFile
      const prevSelectedFiles = tab.selectedFiles

      try {
        let files: FileEntry[]
        if (tab.source === 'local') {
          files = await window.api.fs.listDirectory(tab.currentPath)
        } else {
          const entries = await window.api.dropbox.listFolder(tab.currentPath)
          files = entries.map((e: any) => ({
            name: e.name,
            path: e.path,
            isDirectory: e.isDirectory,
            size: e.size,
            modified: e.modified || '',
            created: '',
            extension: e.isDirectory ? '' : ('.' + e.name.split('.').pop()?.toLowerCase()),
            type: e.isDirectory ? 'folder' : 'unknown'
          }))
        }

        if (get().activeTabId !== activeTabId) return

        // Skip update if file list is identical (avoid unnecessary re-renders
        // during Dropbox sync or watcher noise)
        const prevFiles = tab.files
        if (files.length === prevFiles.length &&
            files.every((f, i) => f.path === prevFiles[i].path &&
                                   f.size === prevFiles[i].size &&
                                   f.modified === prevFiles[i].modified)) {
          return
        }

        // Preserve selection if the file still exists
        const selectedFile = prevSelected
          ? files.find(f => f.path === prevSelected.path) || null
          : null
        const selectedFiles = prevSelectedFiles.filter(
          sf => files.some(f => f.path === sf.path)
        )

        updateActiveTab({ files, selectedFile, selectedFiles })
      } catch {
        // Fallback to full navigateTo
        await get().navigateTo(tab.currentPath)
      }
    },

    runPreflight: async () => {
      const tab = get().tabs.find(t => t.id === get().activeTabId)
      if (!tab?.selectedFile || tab.selectedFile.isDirectory) return

      updateActiveTab({ preflightLoading: true })
      set({ inspectorTab: 'preflight' })
      try {
        const report = await window.api.preflight.run(tab.selectedFile.path)
        updateActiveTab({ preflight: report, preflightLoading: false })
      } catch {
        updateActiveTab({ preflightLoading: false })
      }
    },

    // Clipboard
    clipboard: null,
    osClipboardHasFiles: false,

    refreshOsClipboard: async () => {
      try {
        const st = await window.api.osClipboard.state()
        if (st.hasFiles !== get().osClipboardHasFiles) set({ osClipboardHasFiles: st.hasFiles })
      } catch { /* older main process — ignore */ }
    },

    copyFiles: () => {
      const { selectedFiles, selectedFile } = get()
      const files = selectedFiles.length > 0 ? selectedFiles : (selectedFile ? [selectedFile] : [])
      if (files.length === 0) return
      set({ clipboard: { files, mode: 'copy' } })
      window.api.osClipboard.state().then(st => {
        const c = get().clipboard
        if (c && c.files === files) set({ clipboard: { ...c, osStamp: st.stamp } })
      }).catch(() => {})
    },

    cutFiles: () => {
      const { selectedFiles, selectedFile } = get()
      const files = selectedFiles.length > 0 ? selectedFiles : (selectedFile ? [selectedFile] : [])
      if (files.length === 0) return
      set({ clipboard: { files, mode: 'cut' } })
      window.api.osClipboard.state().then(st => {
        const c = get().clipboard
        if (c && c.files === files) set({ clipboard: { ...c, osStamp: st.stamp } })
      }).catch(() => {})
    },

    pasteFiles: async () => {
      const { clipboard, currentPath } = get()
      if (!currentPath) return

      // Which clipboard is newer? Files copied in Explorer after PressKit's own copy win.
      let os: { hasFiles: boolean; stamp: string } = { hasFiles: false, stamp: '' }
      try { os = await window.api.osClipboard.state() } catch { /* ignore */ }
      // (osStamp still undefined = PressKit's copy happened a moment ago, so it is the newer one.)
      const useOs = os.hasFiles && (!clipboard || (clipboard.osStamp !== undefined && os.stamp !== clipboard.osStamp))

      let paths: string[]
      let mode: 'copy' | 'cut'
      if (useOs) {
        const got = await window.api.osClipboard.readFiles()
        if (got.paths.length === 0) {
          useDialogStore.getState().showAlert('Could not read the files copied in Windows. Try again, or drag them in.')
          return
        }
        paths = got.paths
        mode = got.mode
      } else {
        if (!clipboard) return
        paths = clipboard.files.map(f => f.path)
        mode = clipboard.mode
      }

      // Same name already here → ask, like Explorer does (copying used to replace without a word).
      const sep = currentPath.includes('/') && !currentPath.includes('\\') ? '/' : '\\'
      const here = new Set((get().tabs.find(t => t.id === get().activeTabId)?.files || []).map(f => f.name.toLowerCase()))
      const clashes = paths.filter(p => {
        const name = p.split(/[\\/]/).pop() || ''
        const samePlace = p.toLowerCase() === (currentPath.replace(/[\\/]+$/, '') + sep + name).toLowerCase()
        return !samePlace && here.has(name.toLowerCase())
      })
      if (clashes.length > 0) {
        const names = clashes.slice(0, 8).map(p => `• ${p.split(/[\\/]/).pop()}`).join('\n') + (clashes.length > 8 ? `\n… and ${clashes.length - 8} more` : '')
        const ok = await useDialogStore.getState().showConfirm(
          `${clashes.length === 1 ? 'A file with this name is' : `${clashes.length} files with these names are`} already in this folder:\n\n${names}\n\nReplace ${clashes.length === 1 ? 'it' : 'them'}?`,
          'Replace files?'
        )
        if (!ok) return
      }
      try {
        let results: Array<{ source: string; dest: string; ok: boolean; error?: string }>
        if (mode === 'copy') {
          results = await window.api.fs.copy(paths, currentPath)
        } else {
          results = await window.api.fs.move(paths, currentPath)
          if (useOs) {
            await window.api.osClipboard.clear()
            set({ osClipboardHasFiles: false })
          } else {
            set({ clipboard: null })
          }
        }
        await get().refreshDirectory()

        // Surface any per-file failures — fs.move/copy never throws, it
        // returns ok:false per entry, so silent failures are easy to miss.
        const failures = (results || []).filter(r => !r.ok)
        if (failures.length > 0) {
          const list = failures.map(f =>
            `• ${f.source.split(/[\\/]/).pop()}: ${f.error || 'unknown error'}`
          ).join('\n')
          useDialogStore.getState().showAlert(
            `${mode === 'copy' ? 'Copy' : 'Move'} failed for ${failures.length} file${failures.length === 1 ? '' : 's'}:\n\n${list}\n\n` +
            `Likely cause: the file is open in another application or locked by Dropbox/antivirus.`
          )
        }
      } catch (err) {
        console.error('Paste failed:', err)
        useDialogStore.getState().showAlert(`Paste failed: ${(err as any)?.message || err}`)
      }
    },

    selectAll: () => {
      const tab = get().tabs.find(t => t.id === get().activeTabId)
      if (!tab) return
      updateActiveTab({ selectedFiles: tab.files })
    },

    // New folder
    newFolderPending: false,
    requestNewFolder: () => set({ newFolderPending: true }),
    clearNewFolder: () => set({ newFolderPending: false }),
    createNewFolder: async (name: string) => {
      const { currentPath } = get()
      if (!name.trim() || !currentPath) {
        set({ newFolderPending: false })
        return
      }
      const sep = currentPath.includes('/') ? '/' : '\\'
      const fullPath = currentPath + sep + name.trim()
      const result = await window.api.fs.createDirectory(fullPath)
      set({ newFolderPending: false })
      if (result.ok) {
        await get().refreshDirectory()
      } else {
        useDialogStore.getState().showAlert(`Failed to create folder: ${result.error}`)
      }
    },

    // Convert dialog trigger
    convertRequested: false,
    requestConvert: () => set({ convertRequested: true }),
    clearConvertRequest: () => set({ convertRequested: false }),

    // Combine-PDFs dialog trigger
    mergeRequest: null,
    requestMerge: (paths, skipped, intent = 'combine') => set({ mergeRequest: { paths, skipped, intent } }),
    clearMergeRequest: () => set({ mergeRequest: null }),

    // Picks
    pickedFiles: new Set<string>(),
    picksFilter: 'all',

    loadPicks: async () => {
      const { currentPath } = get()
      if (!currentPath) return
      try {
        const data = await window.api.tools.loadPicks(currentPath)
        set({ pickedFiles: new Set(data.picked || []) })
      } catch {
        set({ pickedFiles: new Set() })
      }
    },

    togglePick: async (fileName: string) => {
      const { currentPath } = get()
      if (!currentPath) return
      try {
        const newPicked = await window.api.tools.togglePick(currentPath, fileName)
        set({ pickedFiles: new Set(newPicked) })
      } catch {}
    },

    togglePickSelected: async () => {
      const { currentPath, selectedFiles, selectedFile, pickedFiles } = get()
      if (!currentPath) return
      const files = selectedFiles.length > 0
        ? selectedFiles.filter(f => !f.isDirectory)
        : selectedFile && !selectedFile.isDirectory ? [selectedFile] : []
      if (files.length === 0) return

      // If all selected are already picked → unpick them, otherwise pick them all
      const allPicked = files.every(f => pickedFiles.has(f.name))
      const newSet = new Set(pickedFiles)
      for (const f of files) {
        if (allPicked) {
          newSet.delete(f.name)
        } else {
          newSet.add(f.name)
        }
      }
      try {
        await window.api.tools.setPicks(currentPath, [...newSet])
        set({ pickedFiles: newSet })
      } catch {}
    },

    clearPicks: async () => {
      const { currentPath } = get()
      if (!currentPath) return
      try {
        await window.api.tools.clearPicks(currentPath)
        set({ pickedFiles: new Set() })
      } catch {}
    },

    setPicksFilter: (filter) => set({ picksFilter: filter }),
  }
})
