# 配置页编辑器（Vue 3 + shadcn-vue + Tailwind CSS + vue-echarts）

`src/page/editor` 是配置页的前端源码，界面组件沿用 shadcn-vue `new-york-v4` 配方（项目配置见根目录 `components.json`），并适配仓库的无 SFC 经典脚本构建管线（`tsc` / `esbuild` / `Bun.build`）移植为 render 函数。

在仓库根目录运行 `pnpm dev`，打开 Vite 打印的本地地址即可调试。开发服务使用独立配置，详见[开发文档](../../../docs/development.md#用-vite-开发配置页)。

仓库不提交 `page/editor/` 构建产物；`pnpm run build:page` 会：

- 在 `page/editor/` 生成预构建产物与源哈希清单 `manifest.json`（发布工作流生成并内置到发布包）；
- 用 Tailwind CSS v4 将 `src/page/editor/styles.css` 编译为 `page/style.css`（仓库内提交的静态样式）。

页面服务（`src/lib/page-build.ts`）在预构建存在且源哈希一致时直接使用；否则在运行时打包：Bun 宿主用 `Bun.build`，Node 回退到 `esbuild`；运行时构建失败则回退已有预构建。

| 文件 | 说明 |
| --- | --- |
| `main.ts` | 入口：注册 ECharts 组件、挂载 `#app` |
| `app.ts` | 外壳：顶栏、移动端导航开关、状态提示条、侧边栏与主视图切换 |
| `runtime.ts` | 状态（`state` / `chrome`）、API 请求与令牌、校验、保存/还原/重启、供应商与模板操作 |
| `styles.css` | Tailwind CSS v4 入口、shadcn 主题 token、宿主 `--magpie-*` 主题兼容与页面样式 |
| `components/ui/` | shadcn-vue 组件配方（render 函数版本）：`button`、`badge`、`input`、`textarea`、`native-select`、`alert` |
| `components/page-shell.ts` | 页面标题与空状态版式 |
| `lib/utils.ts` | `cn()`（`clsx` + `tailwind-merge`） |
| `icons.ts` | Lucide 图标适配组件 |
| `fields.ts` | 基础字段控件：`FieldFrame`、`SecretInput`、`TagList`、`ListEditor`、`KvList`、`CronEditor` 与 `BasicField` |
| `value-editor.ts` | 模型与路由共用的嵌套表单，支持推理档位、字段类型和列表排序 |
| `entries.ts` | 供应商与模板的列表和卡片布局、拖拽排序、编辑弹窗和保存状态 |
| `form.ts` | 默认模板、命名模板与供应商标签页、继承与错误展示 |
| `accounts.ts` | API key / 账号池、`cred` 与 `balance_key` 绑定、立即签到 |
| `capabilities.ts` | 供应商能力探测结果与即时移除标记 |
| `models.ts` | 模型字段：自动获取 / ID 列表 / 手动声明与 catalog 补全 |
| `telegram.ts` | Telegram 账号：应用凭据、账号行与扫码登录 |
| `routes.ts` | 路由管理：接管开关、优先级拖动与声明覆盖 |
| `checkin.ts` | 供应商签到字段：预设 / 自定义 / 上传代码 |
| `overview.ts` | 概览：账号统计（vue-echarts 折线图）、余额与签到 |
| `requests.ts` | 请求记录：结果筛选与请求/响应详情 |
| `json.ts` | 导入/导出页面与签到代码编辑器 |
| `sections.ts` | 默认模板/命名模板/供应商表单的分区与字段定义 |
| `vnode.ts` | `h` 变长子节点包装（Vue 类型只声明 3 个参数） |

## 组件约定

- `components/ui/` 采用 shadcn-vue 的 `data-slot`、`cva` 变体与 `cn()` 类名合并；主题变量遵循 shadcn 命名（`--background`、`--primary`、`--border` 等），并与 Magpie 注入的 `--magpie-bg` / `--magpie-fg` / `--magpie-accent` 对齐。
- 配置页保持无障碍原生语义：`Select` 使用原生 `<select>`（`NativeSelect` 仅套用 shadcn 外观），错误弹窗使用原生 `<dialog>` 并通过 `showModal()` 呈现模态层。
- 打包产物是经典脚本 IIFE（`format: "iife"`），`page/index.html` 用 `<script src="editor/app.js" defer>` 加载，不能用 `type="module"`：Magpie 在沙箱 iframe（不透明源 `Origin: null`）中打开配置页，静态资源按设计不返回 CORS 头，模块脚本会被 CORS 拦截导致空白页。
- 纯逻辑（合并、路径读写、校验、模型元数据）在 `src/page/logic.ts`，页面服务在请求 `/logic.js` 时以 classic 脚本提供给浏览器，暴露为全局 `AutocompactLogic`（`checkin-cron.js`、`service-bridge.js` 同理；源哈希一致时直接使用预构建的 `logic.js` 等文件）。
- `vue`、`vue-echarts`、`echarts`、`reka-ui`、`@lucide/vue`、`class-variance-authority`、`clsx`、`tailwind-merge` 与 `esbuild` 在 `dependencies` 中，供仓库/源码安装运行时构建使用；`tailwindcss` 与 `@tailwindcss/cli` 在 `devDependencies` 中，供 `build:page` 生成 `page/style.css`。发布打包前 `pnpm run strip:page-build-deps` 会从 `package.json` 中剥离运行时构建依赖，发布包使用内置预构建产物与已提交的 `page/style.css`。
