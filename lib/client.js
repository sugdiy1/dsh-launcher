/**
 * dsh-launcher — browser half, rewritten to the DSH Desktop plugin spec.
 *
 * 规范对照（组合优先 / 声明清晰 / 兼容优先）：
 * - 组合优先：不再用 querySelector/MutationObserver 探测并插入侧边栏 DOM，
 *   改为注册官方加法位 slot：入口 → sidebar.footer.action（replaceRisk: none），
 *   面板 → shell.overlay（replaceRisk: none）。不覆盖任何 shipped UI。
 * - 声明清晰：inject 声明 ['slots']，不再依赖运行时 DOM 巧合。
 * - 兼容优先：对外 JSON 路由 /dsh-launcher/* 与 launch_app 工具保持不变，
 *   面板功能（搜索、拼音、图标、右键菜单）原样保留。
 */

window.__ModuleLoader__.load({
  id: "dsh-launcher",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    const React = require("react");

    /* ---------------- shared store ---------------- */

    function makeStore() {
      return {
        open: false,
        listeners: new Set(),
        subscribe(fn) {
          this.listeners.add(fn)
          return () => { this.listeners.delete(fn) }
        },
        setOpen(v) {
          if (this.open === v) return
          this.open = v
          this.listeners.forEach((fn) => fn())
        },
      }
    }

    const store = makeStore()

    /* ---------------- route helpers ---------------- */

    async function getJson(path) {
      let response
      try {
        response = await fetch(path, { method: 'GET', headers: { 'accept': 'application/json' } })
      } catch (e) {
        throw new Error('panel route unavailable: ' + String(e && e.message || e))
      }
      let env
      try {
        env = await response.json()
      } catch (e) {
        throw new Error('panel route returned no JSON: ' + String(e && e.message || e))
      }
      if (!env || env.ok !== true) {
        throw new Error((env && env.error && env.error.message) ? env.error.message : 'panel route error')
      }
      return env.value
    }

    async function post(path, payload) {
      let response
      try {
        response = await fetch(path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload || {}),
        })
      } catch (e) {
        throw new Error('panel route unavailable: ' + String(e && e.message || e))
      }
      let env
      try {
        env = await response.json()
      } catch (e) {
        throw new Error('panel route returned no JSON: ' + String(e && e.message || e))
      }
      if (!env || env.ok !== true) {
        throw new Error((env && env.error && env.error.message) ? env.error.message : 'panel route error')
      }
      return env.value
    }

    /* ---------------- styles (theme-token driven, dark-ready) ---------------- */

    const CSS = `
[data-dsh-launcher-overlay]{position:fixed;inset:0;z-index:200;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.35);pointer-events:auto;}
.launcher-card{display:flex;flex-direction:column;width:min(560px,92vw);max-height:72vh;gap:12px;padding:16px;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2);border-radius:14px;color:var(--dsw-alias-label-primary);font-family:var(--dsw-font-family);}
.launcher-header{display:flex;align-items:center;gap:10px;flex:none;}
.launcher-title{margin:0;font-size:16px;font-weight:700;color:var(--dsw-alias-label-primary);white-space:nowrap;}
.launcher-actions{display:flex;gap:6px;margin-left:auto;}
.launcher-ghost{padding:5px 12px;font-size:12px;color:var(--dsw-alias-label-primary);background:transparent;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;cursor:pointer;white-space:nowrap;font-family:inherit;}
.launcher-ghost:hover{background:var(--dsw-alias-interactive-bg-hover);}
.launcher-input{padding:7px 10px;font-size:13px;color:var(--dsw-alias-label-primary);background:var(--dsw-specific-input-major);border:1px solid var(--dsw-alias-border-l2);border-radius:8px;outline:none;font-family:inherit;box-sizing:border-box;width:100%;}
.launcher-grid{flex:1;overflow:auto;min-height:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(92px,1fr));gap:10px;align-content:start;}
.launcher-cell{display:flex;flex-direction:column;align-items:center;gap:6px;padding:12px 8px;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2);border-radius:10px;cursor:pointer;font-family:inherit;color:var(--dsw-alias-label-primary);}
.launcher-cell:hover{background:var(--dsw-alias-interactive-bg-hover);}
.launcher-divider{grid-column:1/-1;display:flex;align-items:center;gap:6px;padding:10px 4px 4px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary);border-top:1px solid var(--dsw-alias-border-l2);margin-top:10px;}
.launcher-cellIcon{width:34px;height:34px;display:flex;align-items:center;justify-content:center;font-size:20px;flex:none;}
.launcher-cellImg{width:30px;height:30px;object-fit:contain;}
.launcher-cellName{font-size:12px;text-align:center;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;word-break:break-all;}
.launcher-empty{font-size:13px;color:var(--dsw-alias-label-tertiary);text-align:center;padding:24px 0;}
.launcher-toast{position:fixed;left:50%;bottom:36px;transform:translateX(-50%);z-index:300;padding:8px 16px;font-size:13px;border-radius:10px;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary);box-shadow:0 4px 16px rgba(0,0,0,.25);pointer-events:auto;}
.launcher-toast[data-err]{color:var(--dsw-alias-state-error-primary);}
.launcher-menu{position:fixed;z-index:310;min-width:190px;padding:4px;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2);border-radius:10px;box-shadow:0 8px 24px rgba(0,0,0,.35);font-family:inherit;font-size:13px;color:var(--dsw-alias-label-primary);pointer-events:auto;}
.launcher-menuItem{display:flex;align-items:center;gap:8px;padding:6px 10px;border-radius:6px;cursor:pointer;white-space:nowrap;}
.launcher-menuItem:hover{background:var(--dsw-alias-interactive-bg-hover);}
.launcher-entry{display:flex;align-items:center;gap:8px;width:100%;height:32px;padding:0 12px;background:transparent;border:none;border-radius:8px;color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:13px;white-space:nowrap;font-family:inherit;text-align:left;}
.launcher-entry:hover{background:var(--dsw-specific-sidebar-nav-item-hover);color:var(--dsw-alias-label-primary);}
.launcher-entry[data-active]{background:var(--dsw-specific-sidebar-nav-item-active);color:var(--dsw-alias-label-primary);font-weight:600;}
.launcher-entryIcon,.launcher-entryLabel{display:inline-flex;align-items:center;justify-content:center;flex:none;}
.launcher-entryLabel{overflow:hidden;text-overflow:ellipsis;display:block;}
`;

    const LAUNCHER_ICON = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 1.5c2.5 1 4 3.5 4 6.5l-1.5 2.5H5.5L4 8c0-3 1.5-5.5 4-6.5z"/><path d="M6.5 12.5h3M7.5 14h1M10.5 4.5c1.5-.5 2.5-.5 3.5-.5-.5 1-.5 2-.5 3"/><circle cx="8" cy="7" r="1.3"/></svg>'

    /* ---------------- sidebar entry (official slot) ---------------- */

    function LauncherEntry(props) {
      const wide = props && props.wide !== false
      const [open, setOpen] = React.useState(store.open)
      React.useEffect(() => store.subscribe(() => setOpen(store.open)), [])
      const onClick = (e) => {
        e.preventDefault()
        e.stopPropagation()
        store.setOpen(!store.open)
      }
      return React.createElement(
        'button',
        {
          type: 'button',
          className: 'launcher-entry',
          'data-active': open ? 'true' : undefined,
          'aria-label': '应用',
          title: '应用',
          onClick,
        },
        React.createElement('span', { className: 'launcher-entryIcon', dangerouslySetInnerHTML: { __html: LAUNCHER_ICON } }),
        wide
          ? React.createElement('span', { className: 'launcher-entryLabel' }, '应用')
          : null,
      )
    }

    /* ---------------- launcher panel (official overlay slot) ---------------- */

    function looksLikeGlyph(icon) {
      const v = String(icon || '').trim()
      if (!v) return false
      if (/^,0$/.test(v)) return false
      if (/[\\/:]/.test(v)) return false
      return v.length <= 4
    }

    function fuzzyMatch(text, q) {
      text = String(text || '').toLowerCase()
      let idx = 0
      for (const ch of q) {
        idx = text.indexOf(ch, idx)
        if (idx < 0) return false
        idx++
      }
      return true
    }

    function AppIcon(props) {
      const { app } = props
      const [img, setImg] = React.useState(null)
      React.useEffect(() => {
        let alive = true
        if (!looksLikeGlyph(app.icon) && app.iconSource) {
          post('/dsh-launcher/icons', {
            apps: [{ key: (app.path || '') + '|' + (app.iconSource.index || 0), path: app.iconSource.path, index: app.iconSource.index || 0 }],
          }).then((icons) => {
            const b64 = icons && icons[(app.path || '') + '|' + (app.iconSource.index || 0)]
            if (alive && b64) setImg('data:image/png;base64,' + b64)
          }).catch(() => {})
        }
        return () => { alive = false }
      }, [app.path])
      if (looksLikeGlyph(app.icon)) {
        return React.createElement('div', { className: 'launcher-cellIcon' }, app.icon)
      }
      if (img) {
        return React.createElement('div', { className: 'launcher-cellIcon' },
          React.createElement('img', { className: 'launcher-cellImg', src: img, alt: '' }))
      }
      return React.createElement('div', { className: 'launcher-cellIcon' }, app.uninstaller ? '🗑️' : '🚀')
    }

    function LauncherPanel() {
      const open = store.open
      const [apps, setApps] = React.useState([])
      const [loaded, setLoaded] = React.useState(false)
      const [query, setQuery] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [menu, setMenu] = React.useState(null) // {x, y, app}
      const [toast, setToast] = React.useState(null) // {text, err}

      React.useEffect(() => store.subscribe(() => setOpen(store.open)), [])

      const showToast = (text, err) => {
        setToast({ text, err: !!err })
        setTimeout(() => setToast(null), 2600)
      }

      const loadApps = React.useCallback(() => {
        getJson('/dsh-launcher/list').then((list) => {
          setApps(Array.isArray(list) ? list : [])
          setLoaded(true)
        }).catch((e) => {
          setLoaded(true)
          showToast('加载失败：' + String(e && e.message || e), true)
        })
      }, [])

      React.useEffect(() => {
        if (open && !loaded) loadApps()
      }, [open, loaded, loadApps])

      React.useEffect(() => {
        if (!open) { setMenu(null); return }
        const onKey = (e) => {
          if (e.key === 'Escape') { setMenu(null); store.setOpen(false) }
        }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [open])

      if (!open) return null

      const q = query.trim().toLowerCase()
      const filtered = q
        ? apps.filter((a) => fuzzyMatch(a.name, q) || fuzzyMatch(a.pinyin, q) || fuzzyMatch(a.pyInit, q) || fuzzyMatch(a.path, q))
        : apps
      const normals = filtered.filter((a) => !a.uninstaller)
      const unis = filtered.filter((a) => a.uninstaller)

      const launchApp = (app) => {
        if (busy) return
        setBusy(true)
        post('/dsh-launcher/launch', { path: app.path }).then((r) => {
          setBusy(false)
          if (r && r.ok) showToast('已启动 ' + (app.name || app.path), false)
          else showToast((r && r.message) || '启动失败', true)
        }).catch((e) => {
          setBusy(false)
          showToast(String(e && e.message || e), true)
        })
      }

      const doCtx = (route, app, okMsg) => {
        post(route, { path: app.path }).then((r) => {
          showToast((r && r.ok) ? okMsg : ((r && r.message) || '操作失败'), !(r && r.ok))
        }).catch((e) => showToast(String(e && e.message || e), true))
      }

      const copyPath = (app) => {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(app.path).then(() => showToast('已复制: ' + app.path, false)).catch(() => showToast('复制失败', true))
        } else showToast('复制失败', true)
      }

      const onCellContext = (e, app) => {
        e.preventDefault()
        setMenu({ x: e.clientX, y: e.clientY, app })
      }

      const cells = []
      const pushCell = (app) => {
        cells.push(React.createElement('div', {
          key: app.path,
          className: 'launcher-cell',
          onClick: () => launchApp(app),
          onContextMenu: (e) => onCellContext(e, app),
        },
          React.createElement(AppIcon, { app }),
          React.createElement('div', { className: 'launcher-cellName' }, app.name || app.path)))
      }
      normals.forEach(pushCell)
      if (unis.length) {
        cells.push(React.createElement('div', { key: '__divider', className: 'launcher-divider' }, '🗑️ 卸载工具 (' + unis.length + ')'))
        unis.forEach(pushCell)
      }

      return React.createElement('div', {
        'data-dsh-launcher-overlay': '',
        onClick: (e) => { if (e.target === e.currentTarget) store.setOpen(false) },
      },
        React.createElement('div', { className: 'launcher-card' },
          React.createElement('div', { className: 'launcher-header' },
            React.createElement('h2', { className: 'launcher-title' }, '🚀 应用'),
            React.createElement('div', { className: 'launcher-actions' },
              React.createElement('button', { type: 'button', className: 'launcher-ghost', onClick: loadApps }, '刷新'),
              React.createElement('button', { type: 'button', className: 'launcher-ghost', onClick: () => store.setOpen(false) }, '关闭'))),
          React.createElement('input', {
            className: 'launcher-input',
            placeholder: '搜索应用…',
            value: query,
            onChange: (e) => setQuery(e.target.value),
            autoFocus: true,
          }),
          React.createElement('div', { className: 'launcher-grid' },
            !loaded
              ? React.createElement('div', { className: 'launcher-empty' }, '加载中…')
              : filtered.length === 0
                ? React.createElement('div', { className: 'launcher-empty' }, q ? '没有匹配的应用' : '未发现应用')
                : cells)),
        menu ? React.createElement('div', {
          className: 'launcher-menu',
          style: { left: Math.min(menu.x, window.innerWidth - 190 - 8) + 'px', top: Math.min(menu.y, window.innerHeight - 160 - 8) + 'px' },
          onClick: (e) => e.stopPropagation(),
        },
          React.createElement('div', { className: 'launcher-menuItem', onClick: (e) => { e.stopPropagation(); setMenu(null); launchApp(menu.app) } }, '▶️ 打开'),
          React.createElement('div', { className: 'launcher-menuItem', onClick: (e) => { e.stopPropagation(); setMenu(null); doCtx('/dsh-launcher/run-admin', menu.app, '已请求管理员启动 ' + (menu.app.name || '')) } }, '🛡️ 以管理员身份运行'),
          React.createElement('div', { className: 'launcher-menuItem', onClick: (e) => { e.stopPropagation(); setMenu(null); doCtx('/dsh-launcher/reveal', menu.app, '已打开所在文件夹') } }, '📂 打开文件所在位置'),
          React.createElement('div', { className: 'launcher-menuItem', onClick: (e) => { e.stopPropagation(); setMenu(null); copyPath(menu.app) } }, '📋 复制文件地址'),
          React.createElement('div', { className: 'launcher-menuItem', onClick: (e) => { e.stopPropagation(); setMenu(null); doCtx('/dsh-launcher/properties', menu.app, '已打开属性') } }, '⚙️ 属性'))
        : null,
        toast ? React.createElement('div', {
          className: 'launcher-toast',
          'data-err': toast.err ? '' : undefined,
        }, toast.text) : null)
    }

    /* ---------------- plugin ---------------- */

    exports.inject = ['slots'];

    exports.apply = function (ctx) {
      const disposers = []

      // styles: 优先用官方 styles 服务（随 run 清理），缺失时手动注入并自行回收
      const styles = ctx.get('styles')
      if (styles && typeof styles.insert === 'function') {
        const remove = styles.insert(CSS)
        if (typeof remove === 'function') disposers.push(remove)
      } else {
        const styleTag = document.createElement('style')
        styleTag.textContent = CSS
        document.head.appendChild(styleTag)
        disposers.push(() => { styleTag.remove() })
      }

      const slots = ctx.get('slots')
      if (slots !== undefined && typeof slots.inject === 'function') {
        disposers.push(slots.inject('sidebar.footer.action', () => {
          const disposeEntry = slots.register(
            { name: 'sidebar.footer.action', id: 'dsh-launcher', order: 60 },
            LauncherEntry,
          )
          return disposeEntry
        }))
        disposers.push(slots.inject('shell.overlay', () => {
          const disposePanel = slots.register(
            { name: 'shell.overlay', id: 'dsh-launcher-panel' },
            LauncherPanel,
          )
          return disposePanel
        }))
      }

      return () => {
        for (const dispose of disposers.splice(0)) {
          try { dispose() } catch { /* ignore */ }
        }
      }
    }

    return module.exports;
  }
});
