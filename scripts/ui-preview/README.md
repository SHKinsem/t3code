# T3 UI Preview Kit（`scripts/ui-preview/`）

面向 T3 Code Mod 的零依赖 UI 预览底座套件，用于「先 1:1 复刻现网真机基线，再做最小增量改动」的交互式单文件预览与自动验收。

## 目录清单

- `extract-t3-tokens.mjs`：直接解析 `apps/web/src/index.css`（及 `usageProviders.ts`、Tailwind v4 调色板）生成独立浏览器可直接加载的 `t3-theme.css`。
- `t3-shell-base.css`：1:1 复刻现网极简单色 shadcn / Base UI 控件样式（设置弹窗、左侧导航栏、`SettingsSection` / `SettingsGroup` / `SettingsRow` / `FoldedSettingsSection`、`Switch` / `Select` / `Button` / `Input` / `ToggleGroup` / `Badge` 及 Coordinator Hub 骨架）。
- `templates/settings-shell.html`：可插拔的设置页空白真机壳模板。
- `templates/hub-shell.html`：可插拔的 Coordinator Hub 三栏真机壳模板。
- `capture-baseline.mjs`：零依赖无头 Chromium/Edge CDP 验收脚本，自动拦截控制台报错、未捕获异常、外部网络请求与横向溢出，并批量截 PNG 基准图。

## 快速用法

### 1. 提取最新现网 CSS Token

落盘进 `t3code` 仓库后直接运行（默认按 `../..` 定位仓库根目录）：

```bash
node scripts/ui-preview/extract-t3-tokens.mjs
```

在暂存目录运行时用 `--repo` 指定仓库路径：

```bash
node extract-t3-tokens.mjs --repo D:\Projects\t3code --out .\t3-theme.css
```

### 2. 跑无头渲染自检与基准截图（需 Node 22+ 与已安装的 Edge / Chrome）

```bash
node capture-baseline.mjs --file path/to/preview.html --out ./captures --viewport 1440x900
```

如需连续验证多个交互状态并分别截图，可传 `--actions actions.json`：

```json
[
  { "name": "01-coordinator-after" },
  { "name": "02-threads-before", "click": "[data-mode='before']" },
  { "name": "03-light-theme", "click": "[data-theme-toggle]" }
]
```

退出码规则：出现任意 `console.error`、未捕获异常，或离线预览产生外部 HTTP/HTTPS 请求时自动返回非零退出码（调试本地开发服务器时可加 `--allow-external`）。
