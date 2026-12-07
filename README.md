# AgentVerseOS · AI 管理端

> **命名说明**：产品正式名为 **AgentVerseOS**。部署层面的历史标识符保留 `agentportal` 前缀以兼容存量部署：
> systemd 单元 `agentportal-admin`、nginx 容器 `agentportal-nginx`、环境变量 `AGENTPORTAL_HOME`、运行用户 `agentportal`、配置文件 `nginx/agentportal.conf`。

企业私有化 AI 门户：一套**管理端 + 统一登录入口**，为每个用户开通**独立的 OpenClaw 容器租户**，
平台侧统一管控模型、配置、策略、凭据、插件与技能。

- 管理端：Next.js 16 + React 19 + Prisma 7 + MySQL 8.4，默认端口 `3001`
- 用户入口：nginx 统一入口 `http://<部署机>:8890/oc/<用户名>`（登录后自动直达）
- 每个租户：`oc-<用户名>` 容器 + 独立网络 `oc-net-<用户名>` + state 卷 `tenants/<用户名>/`

生产部署请看 [DEPLOY.md](./DEPLOY.md)。

## 核心能力

| 模块 | 说明 |
|---|---|
| 认证与 RBAC | 会话登录、滑块验证码、部门/角色/菜单/按钮权限、数据范围控制 |
| 租户生命周期 | 开通、启动、休眠、重建、批量升级镜像；空闲容器自动 `docker stop` |
| 统一入口 | nginx 为每个租户挂网段并反代，`auth_request` 校验 ticket 后直达容器网关 |
| 配置下发 | 模型、`openclaw.json` 托管路径、MCP、智能体模板、策略统一同步到租户 |
| 凭据库 | API Key 存 `oc_secret`（AES-256-GCM 加密），容器创建时经 `docker run -e` 注入 |
| 标准清单 | 统一维护插件/技能清单并批量下发；休眠记待办，启动/新建自动补装 |
| 审计与观测 | 登录日志、操作日志、租户容器日志查看 |

## 架构

```text
浏览器 ──► nginx :8890 ──► oc-<用户名> 容器（网关 18790+）
             │  auth_request 校验 ticket
             └─ 管理端 :3001（Next.js）──► MySQL :3306
                   │ docker exec / sudo 防火墙重放
                   └─► tenants/<用户名>/（state 卷）
```

- 每个租户独占网段 `10.44.<idx>.0/24`（容器 `.10`、nginx `.2`），nginx 是唯一跨网段实体；
- 宿主 `DOCKER-USER` 链 DROP 跨租户流量，租户变更时管理端即时重放；
- 管理端只通过 Docker API 操作容器，租户配置文件由模板同步生成，不做直接手写。

更多细节见 [DEPLOY.md](./DEPLOY.md) 第 5、6 章。

## 快速开始

运行时要求：Node.js **^20.19 / ^22.12 / >=24**（Prisma 7 硬性要求，推荐 22 LTS）、
Docker Engine + Compose v2。生产部署前请先跑 [DEPLOY.md](./DEPLOY.md) 第 3.1 节的自检。

生产部署（推荐）：

```bash
cd /opt/agentportal/AgentVerseOS
sudo bash deploy/install.sh    # 幂等：依赖 → .env → 迁移 → MySQL/nginx 容器 → systemd → build
sudo -u agentportal vi .env    # 数据库密码、PANEL_SECRET_KEY、TENANT_PUBLIC_HOST（模型在后台「模型配置」添加）
sudo systemctl restart agentportal-admin
```

本地开发：

```bash
cp .env.example .env
docker compose up -d mysql
npm install
npm run db:migrate
npm run dev                    # http://localhost:3000
```

空库首次访问 `/login` 可点「初始化系统默认数据」创建管理员（`admin / Admin123!`，登录后立即改密码）。

> `PANEL_SECRET_KEY`（≥32 字符）是凭据库加解密主密钥，`install.sh` 首次生成 `.env` 时会自动随机；
> 手工部署需用 `openssl rand -base64 32` 自行生成，缺失时「凭据库」不可用。

## 目录结构

```text
AgentVerseOS/
├── deploy/                     # install.sh + systemd 服务模板
├── nginx/agentportal.conf      # 统一入口配置（provisioner 自动生成，勿手改）
├── prisma/                     # schema.prisma + migrations/
├── scripts/                    # 防火墙规则、迁移、诊断、种子脚本
├── tenants/<用户名>/           # 租户 state 卷（运行时生成，备份对象）
├── docker-compose.yml          # MySQL 8.4（admin-system-mysql）
└── src/
    ├── app/
    │   ├── (auth)/login/                # 登录、初始化、自注册
    │   ├── (admin)/admin/
    │   │   ├── page.tsx                 # 工作台
    │   │   ├── profile/                 # 个人中心
    │   │   ├── logs/{login,oper}/       # 登录日志 / 操作日志
    │   │   ├── system/{users,roles,menus,depts}/
    │   │   └── tenants/
    │   │       ├── containers/          # 容器与网络
    │   │       ├── image/               # 镜像与批量升级
    │   │       ├── config/ models/ mcp/ policy/ sync/
    │   │       ├── extensions/          # 广场 / 标准清单 / 凭据库
    │   │       ├── agents/ agent-config/# 智能体与模板
    │   │       └── logs/                # 租户日志
    │   └── api/
    │       ├── auth/                    # 登录、验证码、改密、注册、ticket 校验
    │       ├── admin/{system,tenants,secrets,packages}/
    │       └── chat-handoff/
    ├── components/{admin,auth,tenant,system,logs,profile,ui}/
    ├── lib/
    │   ├── auth/  system/  validators/
    │   ├── tenant/                      # docker、provision、catalog、clawhub、packages、secrets …
    │   ├── logger.ts  captcha.ts  prisma.ts  api.ts  data-scope.ts
    └── generated/prisma/                # Prisma Client 输出目录
```

## 技术栈

| 技术 | 用途 |
|---|---|
| Next.js 16 + React 19 | 全栈框架（App Router、Route Handlers） |
| Prisma 7 + `@prisma/adapter-mariadb` + MySQL 8.4 | ORM 与数据库 |
| Tailwind CSS 4 | 样式 |
| Zod 4 | 请求参数校验 |
| bcryptjs | 密码哈希 |
| @modelcontextprotocol/sdk | MCP 服务探测与配置 |
| Docker Engine + nginx 1.31 | 租户容器与统一入口 |

## 数据表

| 分组 | 表 |
|---|---|
| 组织与权限 | `sys_dept`、`sys_role`、`sys_menu`、`sys_user`、`sys_user_role`、`sys_role_menu` |
| 会话与审计 | `sys_user_session`、`sys_login_log`、`sys_oper_log` |
| 租户 | `sys_tenant`、`oc_tenant_sync`、`oc_tenant_policy_sync` |
| 平台配置 | `oc_model`、`oc_setting`、`oc_unified_policy`、`agent_template` |
| 凭据 | `oc_secret`（AES-256-GCM 密文） |
| 标准清单 | `oc_package`、`oc_package_install` |

## 插件与技能

`spec` 按前缀自动识别来源：

| spec 形式 | 来源 |
|---|---|
| `@scope/name` 或短名 | ClawHub（默认） |
| `npm:包名` / `npm:包名@版本` | npm registry |
| `git:https://...` | Git 仓库 |
| `./路径` / `/绝对路径` | 容器内本地目录 |
| `skills-sh:...` | skills.sh |

- 非 ClawHub 来源自动追加 `--force`（CLI 无 TTY 会直接拒绝安装）；
- 插件须符合 OpenClaw 插件规范并声明兼容的插件 API 版本；技能只需包含 `SKILL.md`；
- 国内网络：`registry.npmjs.org` 可达但慢（约 6s/次）、`github.com` 常不可达，
  建议 npm 类走镜像源、Git 类改 gitee 镜像地址；
- 安装产物落在租户 state 卷（`extensions/`、`git/`、`npm/`、`workspace/skills/`），
  容器重建不丢；新建租户由标准清单自动补装。

详见 [DEPLOY.md](./DEPLOY.md) 第 6 章。

## 常用命令

| 命令 | 说明 |
|---|---|
| `npm run dev` | 开发服务器（3000） |
| `npm run build` / `npm start` | 生产构建 / 启动 |
| `npm run lint` | 代码检查 |
| `npm run db:migrate` | Prisma 迁移（开发） |
| `npm run db:generate` | 生成 Prisma Client（输出 `src/generated/prisma`） |
| `npm run db:push` / `npm run db:studio` | 推送 Schema / Prisma Studio |
| `systemctl status agentportal-admin` | 管理端服务状态 |
| `docker exec agentportal-nginx nginx -t && docker exec agentportal-nginx nginx -s reload` | 重载入口 |

## 开发约定

- 页面放 `src/app`，交互组件放 `src/components`，业务逻辑收敛到 `src/lib`；
- 新增接口同时补齐 Zod 校验、权限点（`requireApiPermission`）与 `logOperation` 日志；
- 租户侧配置一律走模板同步（托管路径见 `src/lib/tenant/catalog.ts`），不直写 `openclaw.json`；
- 敏感值只进 `oc_secret`，明文仅出现在 `docker run -e`，禁止写日志、写配置或回传前端；
- 表结构变更需补迁移文件；部署机无 mysql 客户端时用
  `npx prisma db execute --file prisma/migrations/<目录>/migration.sql --schema prisma/schema.prisma`；
- 提交前执行 `npm run lint` 与 `npx tsc --noEmit`。

## 安全

- `.env` 含密钥，严禁提交；`PANEL_SECRET_KEY` 变更会导致既有凭据密文无法解密；
- 生产环境必须启用 HTTPS，管理端 3001 建议仅内网可达；
- 默认管理员密码首次登录后立即修改；登录/操作日志定期归档。

## License

MIT
