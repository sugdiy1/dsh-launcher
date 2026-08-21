/**
 * dsh-launcher — host half, rewritten to the DSH Desktop plugin spec
 * (https://github.com/anywhere-labs/deepseek-harness-desktop/blob/master/docs/plugin-development.md).
 *
 * 规范对照（组合优先 / 声明清晰 / 兼容优先）：
 * - 组合优先：只通过官方 service 组合能力（tools / webServer / subprocess / fs），
 *   不 monkey-patch、不调用 Desktop 私有 service（desktopRuntime 等）。
 * - 声明清晰：顶部 inject 显式声明全部硬依赖；可选能力一律用 ctx.get() 探测。
 * - 兼容优先：保留 v0.1.0 的 launch_app 工具名与 /dsh-launcher/* 路由不变，
 *   面板客户端无需改动即可继续工作；launcher.yml 路径改为动态解析，不再硬编码用户名。
 *
 * 接口与 Draft 勿混淆：dsh-plugin.json 属于社区 RFC 0001 Draft（倡议形态），
 * 本文件仍是现在可用的 DSH/Cordis 插件实现。
 */

import { PINYIN_DICT } from './pinyin-dict.js'
import { writeFileSync, readFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const name = 'dsh-launcher'
export const inject = ['tools', 'subprocess', 'webServer', 'fs']

const START_MENU_ROOTS = [
  process.env.USERPROFILE + '/AppData/Roaming/Microsoft/Windows/Start Menu/Programs',
  'C:/ProgramData/Microsoft/Windows/Start Menu/Programs',
  process.env.USERPROFILE + '/Desktop',
  'C:/Users/Public/Desktop',
]

/** launcher.yml 动态解析：优先 $DSH_HOME，回退到用户目录下的默认 profile。 */
function launcherYmlPath() {
  const home = process.env.DSH_HOME || (process.env.USERPROFILE + '/.dsh')
  return home.replace(/[\\/]+$/, '') + '/profiles/web/launcher.yml'
}

const PS_PARSE_LNKS = `
param([string]$pathsB64)
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$paths = @()
try { $paths = ([System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($pathsB64)) | ConvertFrom-Json) } catch { $paths = @() }
$shell = New-Object -ComObject WScript.Shell
$out = @()
foreach ($p in $paths) {
  try {
    $s = $shell.CreateShortcut([string]$p)
    $target = [string]$s.TargetPath
    if ($target -ne '') {
      $out += [pscustomobject]@{
        name = [System.IO.Path]::GetFileNameWithoutExtension([string]$p)
        path = $target
        icon = [string]$s.IconLocation
      }
    }
  } catch { }
}
ConvertTo-Json @($out) -Compress -Depth 4
`

const PS_EXTRACT_ICONS = `
param([string]$jobsB64, [string]$outFile)
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class DshIconExtractor {
  [DllImport("shell32.dll", CharSet=CharSet.Unicode)]
  public static extern uint ExtractIconEx(string szFileName, int nIconIndex, IntPtr[] phiconLarge, IntPtr[] phiconSmall, uint nIcons);
  [DllImport("user32.dll")]
  public static extern bool DestroyIcon(IntPtr hIcon);
}
"@
$jobs = @()
try { $jobs = ([System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($jobsB64)) | ConvertFrom-Json) } catch { $jobs = @() }
$results = @()
foreach ($j in $jobs) {
  try {
    $exe = [Environment]::ExpandEnvironmentVariables([string]$j.path)
    $idx = [int]$j.index
    $large = New-Object IntPtr[] 1
    $count = [DshIconExtractor]::ExtractIconEx($exe, $idx, $large, $null, 1)
    if ($count -gt 0 -and $large[0] -ne [IntPtr]::Zero) {
      $icon = [System.Drawing.Icon]::FromHandle($large[0])
      $bmp = $icon.ToBitmap()
      $ms = New-Object System.IO.MemoryStream
      $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
      $results += [pscustomobject]@{ key = [string]$j.key; png = [Convert]::ToBase64String($ms.ToArray()) }
      $ms.Dispose(); $bmp.Dispose(); $icon.Dispose()
      [DshIconExtractor]::DestroyIcon($large[0]) | Out-Null
    } else {
      $results += [pscustomobject]@{ key = [string]$j.key; png = $null }
    }
  } catch { $results += [pscustomobject]@{ key = [string]$j.key; png = $null } }
}
$json = ConvertTo-Json @($results) -Compress -Depth 3
[System.IO.File]::WriteAllText($outFile, $json, (New-Object System.Text.UTF8Encoding($false)))
`

const iconCache = new Map() // key -> base64 | null

/** 计算应用名的拼音全拼与首字母（用于模糊搜索）。未知字符回退原文。 */
function toPinyin(name) {
  let full = ''
  let init = ''
  for (const ch of String(name || '')) {
    if (ch >= '\u4e00' && ch <= '\u9fff') {
      const py = PINYIN_DICT[ch]
      if (py) { full += (full ? ' ' : '') + py; init += py[0] }
      else { full += ch; init += ch }
    } else {
      const lower = ch.toLowerCase()
      if (/[a-z0-9]/.test(lower)) { full += lower; init += lower }
    }
  }
  return { pinyin: full, pyInit: init }
}

/** Resolve a shortcut IconLocation (",0", "C:\x\y.exe,5", emoji…) to an icon source. */
function parseIconSource(icon, fallbackPath) {
  const raw = String(icon || '').trim()
  const fallback = String(fallbackPath || '').trim()
  if (!raw || raw === ',0') return fallback ? { path: fallback, index: 0 } : null
  const m = raw.match(/^([^,]*),(-?\d+)$/)
  if (m) {
    const p = m[1].trim()
    return p ? { path: p, index: parseInt(m[2], 10) } : (fallback ? { path: fallback, index: parseInt(m[2], 10) } : null)
  }
  if (/[\\/:]/.test(raw) || raw.length > 4) return { path: raw, index: 0 }
  return null // emoji
}

export function apply(ctx) {
  const sp = ctx.subprocess
  const fsSvc = ctx.fs
  const launcherYml = launcherYmlPath()

  /* ---------------- shared process helpers ---------------- */

  function tail(reader) {
    if (!reader) return ''
    try {
      const r = reader.readFrom(0)
      return r ? r.text : ''
    } catch {
      return ''
    }
  }

  async function getCwdSafe() {
    try {
      const t = await fsSvc.resolve('.')
      const p = fsSvc.processPath(t)
      if (typeof p === 'string' && p) return p
    } catch { /* ignore */ }
    return 'C:/'
  }

  async function run(argv, signal, cwd, stdinData) {
    let handle
    try {
      handle = sp.spawn({
        argv,
        cwd,
        stdio: {
          stdin: stdinData !== undefined ? { data: stdinData } : 'ignore',
          stdout: { maxBytes: 128 * 1024 },
          stderr: { maxBytes: 128 * 1024 },
        },
        graceMs: 5000,
        signal: signal || undefined,
      })
    } catch (e) {
      return { exitCode: -1, stdout: '', stderr: 'spawn 失败: ' + (e && e.message ? e.message : String(e)) }
    }
    let outcome
    try {
      outcome = await handle.done
    } catch (e) {
      return { exitCode: -1, stdout: '', stderr: 'spawn 失败: ' + (e && e.message ? e.message : String(e)) }
    }
    return { exitCode: outcome.exitCode, stdout: tail(handle.collected.stdout), stderr: tail(handle.collected.stderr) }
  }

  async function resolveExe(name) {
    try {
      return await sp.resolveExecutable(name)
    } catch {
      return name
    }
  }

  /* ---------------- real icon extraction ---------------- */

  async function extractIconBatch(jobs) {
    const result = {}
    const missing = []
    for (const j of jobs) {
      const key = String(j && j.key || '')
      if (!key) continue
      if (iconCache.has(key)) { result[key] = iconCache.get(key); continue }
      if (j && j.path) missing.push({ key, path: String(j.path), index: Number.isInteger(j.index) ? j.index : 0 })
      else { iconCache.set(key, null); result[key] = null }
    }
    if (!missing.length) return result
    const b64 = Buffer.from(JSON.stringify(missing)).toString('base64')
    const tmpPs = join(tmpdir(), 'dsh-launcher-icons-' + Date.now() + '.ps1')
    const tmpOut = join(tmpdir(), 'dsh-launcher-icons-' + Date.now() + '.json')
    try {
      writeFileSync(tmpPs, PS_EXTRACT_ICONS, 'utf-8')
      const ps = await resolveExe('powershell')
      const cwd = await getCwdSafe()
      const r = await run([ps, '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', tmpPs, '-jobsB64', b64, '-outFile', tmpOut], undefined, cwd)
      if (r.exitCode === 0) {
        let arr = []
        try { arr = JSON.parse(String(readFileSync(tmpOut, 'utf-8')).replace(/^\uFEFF/, '')) } catch { /* fallthrough */ }
        if (Array.isArray(arr)) {
          for (const it of arr) {
            const k = String(it && it.key || '')
            if (!k) continue
            const png = typeof it.png === 'string' && it.png ? it.png : null
            iconCache.set(k, png)
            result[k] = png
          }
        }
      }
    } catch { /* extraction failure is non-fatal */ }
    try { unlinkSync(tmpPs) } catch { /* ignore */ }
    try { unlinkSync(tmpOut) } catch { /* ignore */ }
    for (const j of missing) if (!(j.key in result)) { iconCache.set(j.key, null); result[j.key] = null }
    return result
  }

  /* ---------------- app discovery ---------------- */

  async function collectLnkTargets(dirTarget, depth, out) {
    if (depth > 10) return out
    let entries
    try {
      entries = await fsSvc.listDir(dirTarget)
    } catch {
      return out
    }
    for (const entry of entries) {
      if (entry.type === 'directory') await collectLnkTargets(entry.target, depth + 1, out)
      else if (entry.type === 'file' && /\.lnk$/i.test(entry.name)) out.push(entry.target)
    }
    return out
  }

  async function parseLnkBatch(targets) {
    if (!targets.length) return []
    const paths = targets.map((t) => fsSvc.processPath(t))
    const b64 = Buffer.from(JSON.stringify(paths)).toString('base64')
    const ps = await resolveExe('powershell')
    const cwd = await getCwdSafe()
    const r = await run([ps, '-NoProfile', '-NonInteractive', '-Command', '& {' + PS_PARSE_LNKS + '} -pathsB64 ' + b64], undefined, cwd)
    const items = []
    if (r.exitCode !== 0) return items
    const text = (r.stdout || '').trim()
    if (!text) return items
    try {
      const arr = JSON.parse(text)
      if (Array.isArray(arr)) {
        for (const it of arr) {
          if (!it || typeof it.path !== 'string' || !it.path.trim()) continue
          items.push({ name: String(it.name || '').trim(), path: it.path.trim(), icon: String(it.icon || '').trim() })
        }
      }
    } catch { /* 输出无法解析时按无快捷方式处理 */ }
    return items
  }

  /* launcher.yml subset parser: 顶层 apps 列表，项内 name/path/icon 键值行 */
  function parseAppsYaml(text) {
    const apps = []
    let inApps = false
    let cur = null
    for (const raw of String(text || '').split(/\r?\n/)) {
      const hash = raw.indexOf('#')
      const line = (hash >= 0 && (hash === 0 || /\s/.test(raw[hash - 1])) ? raw.slice(0, hash) : raw).trimEnd()
      if (!line.trim()) continue
      const trimmed = line.trim()
      if (!inApps) {
        if (/^apps:\s*(\[\s*\])?\s*$/.test(trimmed)) inApps = true
        continue
      }
      const item = trimmed.match(/^-\s*(.*)$/)
      if (item) {
        cur = { name: '', path: '', icon: '' }
        apps.push(cur)
        const kv = item[1].match(/^([A-Za-z][\w-]*):\s*(.*)$/)
        if (kv && cur[kv[1]] !== undefined) cur[kv[1]] = unquote(kv[2])
        continue
      }
      if (cur) {
        const kv = trimmed.match(/^([A-Za-z][\w-]*):\s*(.*)$/)
        if (kv && cur[kv[1]] !== undefined) cur[kv[1]] = unquote(kv[2])
      }
    }
    return apps.filter((a) => a.path)
  }

  function unquote(value) {
    const v = String(value || '').trim()
    if (v.length >= 2) {
      const first = v[0]
      const last = v[v.length - 1]
      if ((first === '"' && last === '"') || (first === "'" && last === "'")) return v.slice(1, -1)
    }
    return v
  }

  async function listApps() {
    const apps = []
    const seen = new Set()
    const push = (name, path, icon) => {
      const key = String(path || '').trim().toLowerCase()
      if (!key || seen.has(key)) return
      seen.add(key)
      const cleanName = String(name || '').trim() || String(path).trim()
      const cleanPath = String(path || '').trim()
      const cleanIcon = String(icon || '').trim()
      const isUn = /卸载|uninstall|unins/i.test(cleanName) || /(^|[\\/])(unins?\d*|uninst)(\.exe)?$/i.test(cleanPath)
      const src = parseIconSource(cleanIcon, path)
      const py = toPinyin(cleanName)
      apps.push({ name: cleanName, path: cleanPath, icon: cleanIcon, ...(src ? { iconSource: src } : {}), ...(isUn ? { uninstaller: true } : {}), ...(py.pinyin ? { pinyin: py.pinyin, pyInit: py.pyInit } : {}) })
    }
    for (const root of START_MENU_ROOTS) {
      try {
        const target = await fsSvc.resolve(root)
        const info = await fsSvc.stat(target)
        if (!info || info.type !== 'directory') continue
        const targets = await collectLnkTargets(target, 0, [])
        for (const item of await parseLnkBatch(targets)) push(item.name, item.path, item.icon)
      } catch { /* 根目录不可达时跳过 */ }
    }
    try {
      const target = await fsSvc.resolve(launcherYml)
      const info = await fsSvc.stat(target)
      if (info && info.type === 'file') {
        for (const item of parseAppsYaml(await fsSvc.readText(target))) push(item.name, item.path, item.icon)
      }
    } catch { /* launcher.yml 缺失时忽略 */ }
    return apps
  }

  /* ---------------- launch ---------------- */

  async function launchPath(path, args) {
    const p = String(path || '').trim()
    if (!p) return { ok: false, message: '缺少 path（应用可执行文件路径）' }
    try {
      const target = await fsSvc.resolve(p)
      const info = await fsSvc.stat(target)
      if (!info || info.type !== 'file') return { ok: false, message: '路径不存在或不是文件：' + p }
    } catch (e) {
      return { ok: false, message: '路径不可访问：' + (e && e.message ? e.message : String(e)) }
    }
    const cwd = await getCwdSafe()
    try {
      const handle = sp.spawn({
        argv: [p].concat(args || []),
        cwd,
        // 输出模式没有 'ignore'；GUI 应用通常不写 stdio，inherit 是最接近的等价物
        stdio: { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' },
        graceMs: 5000,
      })
      handle.done.catch(() => { /* fire-and-forget：启动结果不观察 */ })
      return { ok: true }
    } catch (e) {
      return { ok: false, message: e && e.message ? e.message : String(e) }
    }
  }

  /* ---------------- context actions ---------------- */

  async function spawnDetached(argv) {
    const cwd = await getCwdSafe()
    try {
      const handle = sp.spawn({
        argv,
        cwd,
        stdio: { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' },
        graceMs: 5000,
      })
      handle.done.catch(() => { /* fire-and-forget */ })
      return { ok: true }
    } catch (e) {
      return { ok: false, message: e && e.message ? e.message : String(e) }
    }
  }

  async function revealPath(path) {
    const p = String(path || '').trim()
    if (!p) return { ok: false, message: '缺少 path' }
    return spawnDetached(['explorer.exe', '/select,' + p])
  }

  async function runAsAdmin(path) {
    const p = String(path || '').trim()
    if (!p) return { ok: false, message: '缺少 path' }
    const ps = await resolveExe('powershell')
    const cmd = "Start-Process -FilePath '" + String(p).replace(/'/g, "''") + "' -Verb RunAs"
    return spawnDetached([ps, '-NoProfile', '-NonInteractive', '-Command', cmd])
  }

  async function openProperties(path) {
    const p = String(path || '').trim()
    if (!p) return { ok: false, message: '缺少 path' }
    const ps = await resolveExe('powershell')
    const b64 = Buffer.from(p, 'utf-8').toString('base64')
    const cmd = "$p=[System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + b64 + "')); $sh=New-Object -ComObject Shell.Application; $dir=Split-Path -Parent $p; $leaf=Split-Path -Leaf $p; $sh.Namespace($dir).ParseName($leaf).InvokeVerb('properties')"
    return spawnDetached([ps, '-NoProfile', '-NonInteractive', '-Command', cmd])
  }

  /* ---------------- route layer ---------------- */

  function getRoute(path, handler) {
    return ctx.webServer.register({
      kind: 'exact',
      path,
      handler: async (req, res) => {
        res.setHeader('content-type', 'application/json')
        try {
          const value = await handler()
          res.end(JSON.stringify({ ok: true, value }))
        } catch (e) {
          res.end(JSON.stringify({ ok: false, error: { code: 'internal', message: e && e.message ? e.message : String(e) } }))
        }
      },
    })
  }

  function postRoute(path, handler) {
    return ctx.webServer.register({
      kind: 'exact',
      path,
      handler: async (req, res) => {
        res.setHeader('content-type', 'application/json')
        try {
          const chunks = []
          let total = 0
          for await (const chunk of req) {
            chunks.push(chunk)
            total += chunk.length
            if (total > 1 << 20) break
          }
          const text = Buffer.concat(chunks).toString('utf8')
          let body = {}
          if (text) {
            try { body = JSON.parse(text) } catch { body = {} }
          }
          const value = await handler(body)
          res.end(JSON.stringify({ ok: true, value }))
        } catch (e) {
          res.end(JSON.stringify({ ok: false, error: { code: 'internal', message: e && e.message ? e.message : String(e) } }))
        }
      },
    })
  }

  /* ---------------- model tool ---------------- */

  ctx.effect(() => ctx.tools.register({
    name: 'launch_app',
    description: '启动本地应用/游戏/工具（可执行文件）。从开始菜单快捷方式与 ~/.dsh/profiles/web/launcher.yml 汇总的列表中按名称匹配后启动；当用户要求打开/启动本机程序时使用。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '应用名称（与启动器列表中的名称一致，如 Notepad、Steam）。' },
        args: { type: 'string', description: '可选启动参数，按空白拆分后传给应用；省略则不传参。' },
      },
      required: ['name'],
    },
    timeoutMs: 60000,
    output: {
      schema: { type: 'object' },
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
      },
    },
    async execute(args) {
      const name = String(args.name || '').trim()
      if (!name) return { ok: false, message: '缺少 name（应用名称）' }
      const list = await listApps()
      const item = list.find((a) => a.name.toLowerCase() === name.toLowerCase()) || list.find((a) => a.name.indexOf(name) >= 0)
      if (!item) {
        const names = list.map((a) => a.name).join('、')
        return { ok: false, message: '未找到应用「' + name + '」' + (names ? '。可用应用：' + names.slice(0, 300) : '') }
      }
      const extra = String(args.args || '').trim().split(/\s+/).filter(Boolean)
      const r = await launchPath(item.path, extra)
      return { ok: r.ok, message: r.ok ? '已启动 ' + item.name : r.message }
    },
  }), 'dsh-launcher: tool launch_app')

  /* ---------------- routes ---------------- */

  ctx.effect(() => getRoute('/dsh-launcher/list', listApps), 'dsh-launcher: GET /list')
  ctx.effect(() => postRoute('/dsh-launcher/launch', async (body) => {
    const path = String(body.path || '').trim()
    const rawArgs = body.args
    const args = Array.isArray(rawArgs) ? rawArgs.map(String) : []
    return launchPath(path, args)
  }), 'dsh-launcher: POST /launch')
  ctx.effect(() => postRoute('/dsh-launcher/icons', async (body) => {
    const rawApps = Array.isArray(body.apps) ? body.apps : []
    const jobs = []
    const seen = new Set()
    for (const a of rawApps) {
      const key = String((a && a.key) || '')
      const path = String((a && a.path) || '').trim()
      const index = Number.isInteger(a && a.index) ? a.index : 0
      if (key && path && !seen.has(key)) { seen.add(key); jobs.push({ key, path, index }) }
    }
    return extractIconBatch(jobs)
  }), 'dsh-launcher: POST /icons')
  ctx.effect(() => postRoute('/dsh-launcher/reveal', async (body) => revealPath(body && body.path)), 'dsh-launcher: POST /reveal')
  ctx.effect(() => postRoute('/dsh-launcher/run-admin', async (body) => runAsAdmin(body && body.path)), 'dsh-launcher: POST /run-admin')
  ctx.effect(() => postRoute('/dsh-launcher/properties', async (body) => openProperties(body && body.path)), 'dsh-launcher: POST /properties')
}
