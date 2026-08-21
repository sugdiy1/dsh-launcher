# dsh-launcher — 规范重写版（DSH Desktop 插件规范）

按 [anywhere-labs/deepseek-harness-desktop](https://github.com/anywhere-labs/deepseek-harness-desktop) 倡议的
[插件开发规范](https://github.com/anywhere-labs/deepseek-harness-desktop/blob/master/docs/plugin-development.md) 与
[生态倡议书](https://github.com/anywhere-labs/deepseek-harness-desktop/blob/master/docs/plugin-ecosystem.md)
重写的「应用调用插件」。原版侧边栏挂载的 `dsh-launcher`（`launcher.yml` + 开始菜单快捷方式 → 启动应用）。

## 版本对照

| 项 | 原版 v0.1.0 | 本版 v0.2.0 |
| --- | --- | --- |
| 版本号 | `0.1.0` | `0.2.0` |
| 侧边栏入口 | 裸 DOM 探测（`querySelector` + `MutationObserver` + `insertBefore`） | 官方加法位 slot `sidebar.footer.action`（`replaceRisk: none`） |
| 弹层面板 | `document.body.appendChild` 手动挂载 | 官方加法位 slot `shell.overlay`（`replaceRisk: none`） |
| Client 依赖声明 | `inject: []`（实际依赖 DOM 结构） | `inject: ['slots']`（声明清晰） |
| Host 依赖声明 | `inject: ['tools', 'subprocess', 'webServer', 'fs']` | 不变（已是官方 service） |
| launcher.yml 路径 | 硬编码 `C:/Users/15595/.dsh/...` | 动态解析 `$DSH_HOME`，回退 `~/.dsh` |
| manifest | 无 | 新增 `dsh-plugin.json`（RFC 0001 Draft 形态） |

## 规范三原则的落实

1. **组合优先**：所有能力都通过官方 slot / service / patch 组合——
   - Host：`tools`（launch_app 工具）、`webServer`（/dsh-launcher/* 路由）、`subprocess`、`fs`；
   - Client：`slots.inject('sidebar.footer.action')` + `slots.inject('shell.overlay')`；
   - 不 monkey-patch、不覆盖其他插件、不调用 Desktop 私有 service（`desktopRuntime` 等）。
2. **声明清晰**：`inject` 显式声明全部硬依赖；可选能力（如 `styles`）用 `ctx.get()` 探测并处理缺失。
3. **兼容优先**：`launch_app` 工具名、`/dsh-launcher/*` 路由路径、面板功能（搜索 / 拼音 / 图标 / 右键菜单）全部保留，升级不破坏已有组合。

## 文件结构

```
dsh-launcher-spec/
├── package.json          # dsh 插件包元数据（bundle + client inject）
├── cordis.patch.yml      # 组合声明：只 insert 自身一行
├── dsh-plugin.json       # RFC 0001 Draft 形态的 manifest（倡议，非运行时契约）
├── README.md
└── lib/
    ├── host.js           # Host 半：launch_app 工具 + /dsh-launcher/* 路由
    ├── client.js         # Client 半：sidebar.footer.action + shell.overlay（React 组件）
    └── pinyin-dict.js    # 拼音字典（GB2312 常用字）
```

## 安装方式

与 dsh 官方插件一致，两种任选：

1. **bundle 安装**：把本目录放入 profile 的 vendor 目录（或作为本地依赖），在
   `package.json` 的 `dsh.profile.bundles` 中加入 `dsh-launcher`，重启 profile。
2. **patch 安装**：在 `cordis.patch.yml` 中 `- insert: [{ id: dsh-launcher, name: dsh-launcher }]`
   （本包已自带该 patch），并确保包可被 Loader 解析。

## 接口与 Draft 勿混淆

- `lib/host.js` / `lib/client.js` 是**现在可用**的 DSH/Cordis 接口实现；
- `dsh-plugin.json` 是社区 [RFC 0001](https://github.com/anywhere-labs/deepseek-harness-desktop/blob/master/dsh-community-fabric/docs/rfcs/0001-plugin-manifest-capabilities-events.md)
  的 **Draft 形态声明**（`$schema` 为占位标识符），当前没有对应运行时，仅作生态规范演进的对照物，不作为依赖或发布目标。
