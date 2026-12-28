# InkToStory · 落笔成章

面向百万字长篇连载的 AI 小说创作工作台。

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.12-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![pnpm](https://img.shields.io/badge/pnpm-%3E%3D9.0-F69220?logo=pnpm&logoColor=white)](https://pnpm.io/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)](https://react.dev/)
[![Hono](https://img.shields.io/badge/Hono-4.13-E36002?logo=hono&logoColor=white)](https://hono.dev/)
[![SQLite](https://img.shields.io/badge/SQLite-WAL-003B57?logo=sqlite&logoColor=white)](https://www.sqlite.org/)

**InkToStory（落笔成章）** 是一套专为中文长篇网文与连载小说打造的 Web 全流程创作平台。系统集成了高屏占比三栏沉浸写作台、内置长篇智能体 **「小豹」**、编辑器独立 AI 辅助工具、百万字分级防吃书记忆引擎、网文风向标、技能库、交稿中心与后台统一多模型中转站，开箱即用，无需额外安装 Docker 或外部数据库。

---

## 目录

- [核心特性](#核心特性)
- [技术栈与目录结构](#技术栈与目录结构)
- [快速开始](#快速开始)
- [环境变量说明](#环境变量说明)
- [生产环境部署（Linux 双槽位零中断发布）](#生产环境部署linux-双槽位零中断发布)
- [外部交稿对接协议](#外部交稿对接协议)
- [常用开发与检查命令](#常用开发与检查命令)
- [安全与使用建议](#安全与使用建议)

---

## 核心特性

### 1. 三栏沉浸式长篇创作工作台
- **结构化书库管理**：在同一工作台内统一管理作品详情、本书总纲、分卷卷纲、单章章纲、章节正文、人物卡片、世界观设定与灵感随笔。
- **类 WPS 富文本编辑体验**：基于 Tiptap 3 构建，支持字数实时统计、排版样式调整、浅色/深色主题切换与桌面/移动端适配。
- **防丢稿安全闸门**：切换路由或离开写作台前自动检测未保存变更，支持一键保存并安全跳转。

### 2. 内置长篇创作智能体「小豹」
- **`@` 8 大类书库精准引用**：在对话中通过 `@` 直接关联「作品标签 / 本书总纲 / 灵感 / 章节正文 / 章纲 / 卷纲 / 人物 / 世界观」，按需精准注入上下文。
- **回复一键落稿与差异确认**：支持将智能体生成的正文或修改建议直接写入编辑区，提供红绿 Diff 对比确认替换与一键撤销；支持结构化工作台动作卡片，辅助新建/更新设定与卷章。
- **多格式文档与图片附件**：支持上传常见文档（Word / WPS / PDF / TXT / Markdown / Excel / PPT / RTF / CSV 等）与图片参与上下文对话，支持思考过程展示与长流式输出断点保护。

### 3. 编辑器顶部 5 项独立正文 AI 工具
内置 5 项与主对话分离的轻量高频正文工具，支持按动作独立配置偏好模型与自定义提示词：
- **续写正文**：紧接当前章节末尾自然续写，支持衔接预览与一键追加。
- **推进剧情**：结合章纲、核心冲突与未回收伏笔推进后续情节。
- **纠错润色**：全文纠错与去 AI 味润色，直接进入正文红绿差异对比确认。
- **防吃书审稿**：对照总纲、人物设定与前文记忆核查逻辑漏洞、设定冲突与节奏问题。
- **润色选段**：针对高亮选中的局部段落精修，确认后精准替换。

### 4. 百万字分级记忆防吃书引擎
- 后台异步队列自动提取章节摘要、人物状态变动与关键剧情线索，通过 SQLite 跨进程租约与并发控制避免触发上游模型限流。
- 写作与对话时按 Token 预算动态拼装长期记忆与近期正文上下文，缓解长篇连载中的设定遗忘与前后矛盾问题。

### 5. 全链路创作辅助中心
- **自由对话**：脱离单一作品的独立多轮对话空间，支持多格式附件解析与可选联网检索。
- **技能库**：内置并支持自定义写作技能模板（如去 AI 味、节奏与钩子、题材规范等），可灵活挂载至创作场景。
- **网文风向标**：聚合番茄、起点、七猫、纵横、书旗五大平台榜单与题材趋势，支持图表化洞察、AI 拆榜分析与一键创建新书。
- **AI 封面生成**：根据作品题材与简介辅助生成并管理书籍封面。

### 6. 多格式导入导出与交稿中心
- **整书智能导入**：支持 `.txt` / `.md` / `.docx` / `.doc` / `.wps` / `.pdf` / `.rtf` 文件自动识别编码与卷章结构（支持自定义章节正则），导入前提供结构预览。
- **整书导出与版本固化**：支持导出 Word（`.docx`）与 TXT；在交稿中心提交稿件时自动固化该版本的只读快照，后续继续改稿不影响已交版本，并预留外部审稿系统签名回调对接协议。

### 7. 后台多模型统一配置与平滑运维
- **统一中转站管理**：支持 OpenAI、Anthropic、Google 及任意 OpenAI-Compatible 中转接口，集中配置多模型、参数与权限；API Key 与认证头使用 `APP_SECRET` 加密存储于本地数据库。
- **单机高性能与零中断热更新**：基于 SQLite WAL 单机部署，支持 Linux 双槽位零中断发布；浏览器定期侦测 `/api/version`，发现新版本时以克制轻提示提醒作者写完当前段落后「保存并更新」，旧版静态资源自动归档保留，避免发版期间踢下线或丢稿。

---

## 技术栈与目录结构

| 层级 | 主要技术 |
| --- | --- |
| **前端 (`@luobi/web`)** | React 19、TypeScript 5.8、Vite 6、Tailwind CSS 4、Tiptap 3、Vercel AI SDK React (`@ai-sdk/react`)、`diff`、`lucide-react` |
| **后端 (`@luobi/server`)** | Node.js 22.12+、Hono、Drizzle ORM、`better-sqlite3` (WAL)、Vercel AI SDK (`ai` + OpenAI / Anthropic / Google / OpenAI-Compatible Providers)、`sharp`、`mammoth`、`docx`、`unpdf`、`word-extractor`、`xlsx` |
| **共享契约 (`@luobi/shared`)** | TypeScript、Zod（前后端唯一校验真源）、字数统计、Diff 与状态推演纯函数 |
| **包管理与测试** | pnpm Workspace、Vitest |

```text
InkToStory/
├── shared/                 # 前后端共享类型契约、Zod Schema、Diff 与纯逻辑工具
├── server/                 # Hono API 服务、SQLite 数据库、AI 调度、记忆引擎、网关与测试
│   └── src/
│       ├── db/             # Drizzle 表结构、初始化与内置技能种子
│       ├── lib/            # 认证、加密、记忆队列、导入导出、网文风向、平滑排空等核心库
│       ├── routes/         # auth / works / chat / free-chat / editor-ai / memory / skills / trends / submissions / admin
│       ├── app.ts          # Hono 应用装配与安全中间件
│       ├── gateway.ts      # 双槽位平滑切换本地网关
│       └── index.ts        # 服务入口与优雅停机
├── web/                    # React 19 + Vite 前端单页应用
│   └── src/
│       ├── components/     # 编辑器、小豹侧栏、正文 AI 面板、导入导出、记忆抽屉等组件
│       ├── pages/          # 登录、我的作品、写作工作台、自由对话、技能库、风向标、交稿中心、后台配置
│       └── stores/         # 认证、主题、版本侦测状态管理
├── scripts/                # 本地启动、不可变快照构建、静态资源归档、Linux 双槽部署与压测脚本
├── .env.example            # 完整运行环境配置示例
├── package.json            # Monorepo 根脚本
└── pnpm-workspace.yaml     # pnpm 工作空间定义
```

---

## 快速开始

### 环境要求

- **Node.js** `>= 22.12.0`
- **pnpm** `>= 9.0.0`
- 无需额外安装 Docker、PostgreSQL 或 Redis

### 方式一：本地一键启动（推荐）

```bash
git clone https://github.com/6TAAT6/InkToStory.git
cd InkToStory
pnpm install
./scripts/start.sh
```

- 首次运行会自动构建并生成仅本机可读的 `.env`（文件权限 `600`），内含随机生成的 `APP_SECRET` 与管理员初始随机密码。
- 请打开本地 `.env` 查看首次登录管理员口令，并在首次登录后及时修改密码。
- 默认访问地址：`http://127.0.0.1:3080`。

### 方式二：开发热更新模式

1. 复制环境配置模板并填写必需项（至少设置 `APP_SECRET` 与 `INIT_ADMIN_PASSWORD`）：

```bash
cp .env.example .env
```

2. 安装依赖并同时启动前后端热更新服务：

```bash
pnpm install
pnpm dev
```

- 前端开发地址：`http://localhost:5173`
- 后端 API 地址：`http://127.0.0.1:3080`

---

## 环境变量说明

完整注释与高级调优项请参见 [`.env.example`](./.env.example)。以下为最常用的核心配置：

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | 服务端监听地址，建议保持回环地址并前置 HTTPS 反向代理 |
| `PORT` | `3080` | 服务端监听端口 |
| `DATA_DIR` | `./data` | SQLite 数据库、封面与交稿快照存储目录（生产环境建议使用绝对路径） |
| `APP_SECRET` | *(必填)* | 加密主密钥，用于加密存储库中的中转站 API Key 与认证头 |
| `INIT_ADMIN_USERNAME` | `admin` | 首次建库初始化的管理员用户名 |
| `INIT_ADMIN_PASSWORD` | *(首次必填)* | 首次初始化管理员口令（至少 8 位非弱口令；使用 `start.sh` 时自动生成） |
| `PUBLIC_ORIGIN` | 空 | 允许的外部浏览器访问来源，多个以逗号分隔（如 `https://story.example.com`） |
| `TRUST_PROXY` | `false` | 是否位于受信任的 HTTPS 反向代理之后 |
| `MEMORY_JOB_CONCURRENCY` | `1` | 后台记忆提取并发上限，防止整书导入触发上游接口限流 |
| `DRAIN_TIMEOUT_MS` | `900000` | 平滑下线等待在途保存与流式对话落库的超时上限（毫秒） |

---

## 生产环境部署（Linux 双槽位零中断发布）

项目内置了单机双槽位无感发布脚本，适合团队内部服务器或小型生产环境长期运行：

```bash
./scripts/deploy-linux.sh 3080 /var/lib/luobi-data
```

### 发布机制要点
- **双槽位零中断切换**：本机切换网关监听目标端口（如 `3080`），应用实例在相邻双槽位端口交替运行不可变发布快照并共享同一数据目录与 SQLite 跨进程租约。新槽位健康检查通过后平滑接管流量，老槽位安静等待已开始的保存、交稿、记忆提取与流式对话全部完成后再退出。
- **作者自愿更新防丢稿**：前端自动轮询 `/api/version`，发现新版本时在顶部展示轻提示，作者可在写完当前段落后点击「保存并更新」并精准回到原章节；旧版前端静态资源自动归档（默认保留 30 天、上限 300 MB），未刷新页面仍可正常保存。
- **网关维护窗口说明**：仅首次从旧单服务迁移（`--migrate-legacy`）或升级网关自身代码（`--reload-gateway`）会产生数秒切换窗口；日常业务发版不重启网关。

### Nginx 反向代理参考配置

对外开放时建议前置 HTTPS 反向代理（Nginx / Caddy），并在 `.env` 中配置 `PUBLIC_ORIGIN=https://你的域名` 与代理信任参数，同时为流式对话接口关闭代理缓冲：

```nginx
location /api/chat/ {
  proxy_pass http://127.0.0.1:3080;
  proxy_http_version 1.1;
  proxy_set_header Connection "";
  proxy_set_header Host $host;
  proxy_set_header X-Real-IP $remote_addr;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_buffering off;
  proxy_cache off;
  proxy_read_timeout 360s;
  proxy_send_timeout 360s;
}
```

---

## 外部交稿对接协议

作者在「交稿中心」点击交稿后，服务端自动生成并固化该版本的整书 TXT 与 Word（`.docx`）只读快照。管理员可在「后台配置 → 外部交稿对接」中配置外部接收地址与签名密钥：

- **出站推送验签**：请求头携带 `x-luobi-signature`，值为 `HMAC-SHA256(rawBody, secret)`。
- **审稿状态回调**：外部系统可调用 `POST /api/submissions/callback` 回传审稿状态（`submitted` / `approved` / `rejected` / `failed`），服务端采用常量时间验签并阻止非法状态回退。

---

## 常用开发与检查命令

```bash
# 全仓 TypeScript 严格类型检查
pnpm typecheck

# 运行共享层与服务端单元及集成测试
pnpm test

# 构建 shared / web / server 生产产物
pnpm build

# 分别启动前后端开发服务
pnpm dev:server
pnpm dev:web
```

---

## 安全与使用建议

- **严禁提交 `.env` 与 `data/` 目录**：真实加密主密钥、管理员口令、业务数据库与导出快照均保存在本地，已在 `.gitignore` 中默认排除。
- **及时修改初始口令**：首次启动生成初始管理员账号后，请在系统内修改密码并为不同创作者分配独立账号。
- **生产部署开启 HTTPS**：公网或跨网段部署时请务必通过 HTTPS 反向代理访问，并按 `.env.example` 中的代理信任规范配置来源白名单。
