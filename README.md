<p align="center"><img src="docs/images/echo-avatar.jpg" width="180" alt="Echo"></p>

# Echo — 英语教学 QQ 机器人与教学工作台

Echo 是一个面向英语教学团队的 QQ 机器人与网页工作台：支持班级名单、练习报表、日精进与接龙收集、学情汇总、考核提醒和英语学习对话。

本仓库是从原项目整理出的**通用源码包**：不含公司课程资源、真实学生数据、账号凭据和内部部署资料。你可以自备模型、网关和空数据库运行它。

> 不想自己动手？把 [让 AI 帮你安装](docs/AI-安装提示词.md) 里的提示词整段发给你的 AI 助手，它会按步骤装好并启动。

## 界面预览

> 以下截图均为**合成数据演示**，不是真实班级与学生。

| 今日工作台 | APP 练习报表 |
|---|---|
| ![今日工作台](docs/images/dashboard.jpg) | ![APP 练习报表](docs/images/app-report.jpg) |

| 任务收集 | 结课导出 |
|---|---|
| ![任务收集](docs/images/task-panel.jpg) | ![结课导出](docs/images/closure-options.jpg) |

## 运行环境

| 依赖 | 要求 |
|---|---|
| Node.js | **>= 22.13**（开发与验证使用 24.x） |
| npm | >= 10（验证使用 11.x） |
| Python（**可选**） | 3.10+，需 `Pillow`、`openpyxl`；仅用于学情报表/图片渲染相关测试与功能 |

> Python 不是启动必需项。只有运行报表渲染相关测试或功能时才需要；未安装时相关测试会失败，请按下方说明安装或指定解释器。

## 安装与启动

```bash
# 1. 安装依赖
npm ci

# 2. 生成 Prisma 客户端（必须单独执行；npm 11+ 默认不执行依赖的 postinstall）
npm run db:generate

# 3. 初始化空数据库（SQLite）
#    默认读取 .env 的 DATABASE_URL；也可临时指定：
#    DATABASE_URL="file:./data/echo.db" npx prisma db push
npx prisma db push

# 4. 可选：创建空的知识库目录（不创建时服务启动会直接报错）
mkdir knowledge

# 5. 配置环境变量
cp .env.example .env   # 按需填写模型、QQ 网关等

# 6. 启动
npm run dev    # 开发模式
npm start      # 运行已构建的 dist
```

### 关于知识库目录

`knowledge/` 存放课程知识 Markdown（front matter + 正文）。它默认不随仓库分发：

- 目录不存在时，服务启动会抛 `KNOWLEDGE_ERROR` 并退出；
- 目录为空时服务可正常启动，知识检索返回 0 条；
- 需要教学知识时，按 `knowledge/<级别>/<主题>.md` 的结构自行准备。

### 关于 Python 与报表渲染

报表渲染脚本位于 `scripts/teaching-report/`，调用本机 Python：

```bash
pip install Pillow openpyxl
```

默认使用 PATH 中的 `python`。若你的解释器不叫 `python`（如 `python3`、虚拟环境路径），用环境变量指定：

```bash
# Windows (PowerShell)
$env:ECHO_TEST_PYTHON="C:\Python312\python.exe"

# macOS / Linux
export ECHO_TEST_PYTHON=/usr/bin/python3
```

未设置且 PATH 中没有 `python` 时，渲染相关测试会失败，其余测试不受影响。

## 测试与构建

```bash
npm run typecheck   # TypeScript 类型检查
npm test            # 单元与集成测试（vitest）
npm run build       # 构建到 dist/
```

发布前校验可用 `npm run verify`（typecheck + lint + format + test + build）。

## 配置说明

- 所有配置通过环境变量提供，模板见 `.env.example`。
- 模型、QQ 网关、语音识别、视觉等外部能力均为可选，未配置时相关功能关闭。
- 仓库不包含任何真实凭据；`.env`、数据库、`knowledge/`、`data/` 均被 `.gitignore` 排除。

## 安全与隐私

- 不提交账号、密钥、Cookie、真实聊天记录与班级数据。
- 部署到公网前，请自行配置管理员账号与访问控制。

## 许可证

本项目采用 **Apache License 2.0**，全文见仓库根目录 `LICENSE`；版权声明见 `NOTICE`，第三方依赖许可见 `THIRD-PARTY-NOTICES.md`。

允许修改、闭源商用和收费，仅需遵守 Apache-2.0 的常规条款（保留版权与许可声明、修改文件注明变更等）。

## 致谢

本项目源于 King 发起的 Echo 开源项目。感谢原项目及所有贡献者。

> 致谢为自愿行为，不构成许可证条款；不要求下游公开修改或回馈代码。
