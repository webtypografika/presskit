// Dev-only harness: the top toolbar on its own, in a plain browser, with a
// mocked window.api — to check what happens when the window gets narrow
// (George, 18/12: portrait screen in the print room). Serve with:
//   npx vite serve --config src/renderer/vite.preview.config.mts
// then open http://localhost:5199/preview-toolbar.html — NOT part of the build.
import { createRoot } from 'react-dom/client'
import './globals.css'

// Any window.api.x.y(...) resolves to nothing. Enough for the toolbar to draw.
const noop: any = new Proxy(function () {}, {
  get: () => noop,
  apply: () => Promise.resolve(null),
})
;(window as any).api = noop

const { useAppStore } = await import('./stores/app-store')
const { Toolbar } = await import('./components/layout/Toolbar')

const file = {
  name: 'IMG-20261216-WA0026.jpg', path: 'C:\\Prints\\[QT-2026-0618] MP\\IMG-20261216-WA0026.jpg',
  isDirectory: false, size: 289100, modified: '', extension: '.jpg', type: 'jpeg',
}
useAppStore.setState({
  currentPath: 'C:\\Prints\\[QT-2026-0618] MP',
  selectedFile: file as any,
  selectedFiles: [file as any],
  viewMode: 'grid',
  showSidebar: true,
  showInspector: true,
} as any)

createRoot(document.getElementById('root')!).render(
  <div style={{ background: 'var(--th-bg-secondary)', color: 'var(--th-text-primary)' }}>
    <Toolbar />
  </div>
)
