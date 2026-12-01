# 让 AI 帮你安装

把下面这段**整段复制**，发给你的 AI 助手（Claude Code、Codex、Cursor、DeepSeek Harness 等都可以），它就能帮你把 Echo 装到本机跑起来。

```text
请帮我把 Echo 项目安装到本机并启动，按顺序执行，遇到错误先停下来告诉我具体哪一步失败、报错原文是什么。

仓库地址：https://github.com/Xishi-King/echo

步骤：
1. 检查 Node.js 版本是否 >= 22.13；如果没装或版本不够，告诉我需要安装哪个版本，先不要继续。
2. 把仓库克隆到本地（或下载 ZIP 解压），进入项目根目录。
3. 执行 npm ci 安装依赖。
4. 执行 npm run db:generate（必须单独执行；npm 11 及以上默认不会自动运行依赖的 postinstall）。
5. 执行 npx prisma db push 初始化一个空的 SQLite 数据库。
6. 创建空目录 knowledge（不创建这个目录，服务启动会直接失败）。
7. 复制 .env.example 为 .env，暂时保持默认值（mock 模式），不要填写任何真实密钥。
8. 执行 npm run dev，等日志出现 "Server listening"。
9. 访问 http://127.0.0.1:<启动日志里的端口>/health，确认返回 200 且 database 为 connected。
10. 把以下结果告诉我：每步是否成功、失败时的原始报错、最终访问地址。

补充要求：
- 这是本地试用，不要连接任何真实 QQ、生产环境或外部业务系统。
- 如果你是 Windows，命令用 npm.cmd 代替 npm。
- 如果需要学情报表/图片渲染功能，再额外安装 Python 3.10+ 并执行 pip install Pillow openpyxl，然后设置环境变量 ECHO_TEST_PYTHON 指向该解释器；不需要就先跳过。
```

## 说明

- 这段提示词只做"本地跑起来"，不涉及任何账号、密钥或真实数据。
- 装完之后如果你想让 AI 继续改代码或加功能，再告诉它"现在修改 XXX 功能"即可。
- 常见失败原因：
  - `npm ci` 后类型检查报大量 `implicitly has an 'any' type` → 没执行第 4 步的 `npm run db:generate`。
  - 启动时报 `KNOWLEDGE_ERROR ... knowledge` → 没执行第 6 步建空目录。
  - 报表相关测试失败 → 没有 Python 或没装 `Pillow` / `openpyxl`。
