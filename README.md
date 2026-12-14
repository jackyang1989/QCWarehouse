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
npm run db:demo:checkout
npm run dev
```

（若只需基础夹具且暂不启用本地沙盒下单目录，可改用 `npm run db:demo`。）

在另一个终端运行 `npm run worker`。浏览器访问 `http://localhost:3000`，客户和员工分别从 `/login` 与 `/staff/login` 登录。本地演示数据仅用于开发验证。

M10 视频工位的原片校验需要 Worker 能执行 FFmpeg 提供的 `ffprobe`。可用 `QCW_FFPROBE_PATH` 指定可执行文件位置。

OCR 和完整集成测试需要 Python 3.11 或 3.12 及对应依赖：

```bash
python3.12 -m venv .venv
source .venv/bin/activate
python3 -m pip install -r scripts/ocr-requirements.txt -r scripts/contract-requirements.txt
```

## 新安装：首次管理员授权（非演示）

仅限获授权的部署人员和经核实的首位负责人。空库完成正式迁移后、开放注册前操作；不要运行 `db:demo`。升级已有系统时保留原账号，不能用此流程重建管理员或找回密码。

1. 从受控环境向应用和安装命令注入一致的 `APP_URL`、`DATABASE_URL`、`AUTH_OTP_PEPPER` 和 `QCW_DEMO=0`。站点必须使用 HTTPS，只有本机隔离测试允许回环 HTTP。另核对并仅向安装命令提供 `QCW_OWNER_TARGET_ORIGIN`（站点源，含协议和非默认端口，不带路径或末尾斜杠）、`QCW_OWNER_TARGET_DATABASE`（目标数据库名）。
2. 经独立渠道确认负责人身份及工作邮箱，将邮箱指定为 `QCW_OWNER_VERIFIED_EMAIL`。`QCW_OWNER_BOOTSTRAP_FILE` 必须为仓库外、当前用户独占目录（0700）中尚不存在的文件绝对路径。`QCW_OWNER_TTL_SECONDS` 为 1–900 秒，默认 900 秒，包含绑定验证器和完成建号的时间。
3. 在项目根目录执行 `node --import tsx scripts/provision-first-owner.mts --issue`。安装凭证只写入专用文件（0600）。通过可信渠道交给指定负责人，交付后按密钥处置要求移除文件。不要将凭证放入 URL、命令行参数、工单、截图或日志。
4. 负责人在目标站点的 `/admin/setup` 核对邮箱与安装凭证，用同一浏览器绑定动态验证器、设置强密码、确认身份并填写真实经营主体草稿。离开前离线保管一次性显示的恢复码。成功后授权入口永久关闭；登录运营后台继续开业准备。此操作不批准商业配置、收款或生产发布。

撤销未完成授权：核准同一目标后执行 `node --import tsx scripts/provision-first-owner.mts --revoke`，并安全处置已交付文件。中断后先在原浏览器核对进度；若授权过期、身份有误或验证器密钥丢失，撤销并重新核验后使用新文件路径签发。重新签发成功会替代之前的未完成授权。若已建号，仅允许正常登录或独立受控恢复，不得删改审计、账号或数据以重开初始化。

## 验证

推送前运行 `scripts/gate.sh`，覆盖契约、类型与国际化检查、空库迁移和关系校验、构建及集成测试。数据库使用隔离环境，完整命令和配置要求见 [统一门禁说明](docs/ci-gate.md)。CI 配置见 [Core contract 工作流](.github/workflows/core-contract.yml)。

## 文档

- [生产级统一重构执行指令](docs/QC_Warehouse_生产级统一重构执行指令_最终完整01-116_AI服务与专业翻译全业务闭环版.md)是冻结的原始需求权威。
- [产品需求与验收规范](docs/QCWarehouse_PRD_v3_MultiCategory.md)和[开发规格](docs/开发规格.md)描述产品范围、技术协议和验收要求。
- [分包排期与需求追踪矩阵](docs/生产级统一重构分包排期与需求追踪矩阵.md)和[开发排期与任务台账](docs/开发排期与任务台账.md)记录任务依赖、状态和证据。
- [AGENTS.md](AGENTS.md)记录开发协作和项目工程规范。

外部服务的配置使用环境变量或密钥管理服务。联调与生产开放状态以任务台账和实际验收证据为准。
