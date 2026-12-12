# QC Warehouse

QC Warehouse 是一个第三方实物检查和仓储履约平台，包含客户门户、仓库工作台、运营后台和后台 Worker。服装是首发运营品类，其他品类通过配置与准入流程管理。

## 本地启动

需要 Node.js 22 或更新版本、PostgreSQL 16，以及 Docker Compose（使用容器数据库时）。

```bash
npm ci
docker compose up -d db
cp .env.example .env
openssl rand -hex 32
```

在 `.env` 中设置独立开发数据库连接，将生成的随机值填入 `AUTH_OTP_PEPPER`，并设置 `QCW_DEMO=1`。然后运行：

```bash
npm run db:migrate
npm run db:demo
npm run dev
```

在另一个终端运行 `npm run worker`。浏览器访问 `http://localhost:3000`，客户和员工分别从 `/login` 与 `/staff/login` 登录。本地演示数据仅用于开发验证。

M10 视频工位的原片校验需要 Worker 能执行 FFmpeg 提供的 `ffprobe`。可用 `QCW_FFPROBE_PATH` 指定可执行文件位置。

OCR 和完整集成测试需要 Python 3.11 或 3.12 及对应依赖：

```bash
python3.12 -m venv .venv
source .venv/bin/activate
python3 -m pip install -r scripts/ocr-requirements.txt -r scripts/contract-requirements.txt
```

## 验证

推送前运行 `scripts/gate.sh`，覆盖契约、类型与国际化检查、空库迁移和关系校验、构建及集成测试。数据库使用隔离环境，完整命令和配置要求见 [统一门禁说明](docs/ci-gate.md)。CI 配置见 [Core contract 工作流](.github/workflows/core-contract.yml)。

## 文档

- [生产级统一重构执行指令](docs/QC_Warehouse_生产级统一重构执行指令_最终完整01-116_AI服务与专业翻译全业务闭环版.md)是冻结的原始需求权威。
- [产品需求与验收规范](docs/QCWarehouse_PRD_v3_MultiCategory.md)和[开发规格](docs/开发规格.md)描述产品范围、技术协议和验收要求。
- [分包排期与需求追踪矩阵](docs/生产级统一重构分包排期与需求追踪矩阵.md)和[开发排期与任务台账](docs/开发排期与任务台账.md)记录任务依赖、状态和证据。
- [AGENTS.md](AGENTS.md)记录开发协作和项目工程规范。

外部服务的配置使用环境变量或密钥管理服务。联调与生产开放状态以任务台账和实际验收证据为准。
