# AgentVerseOS 部署文档

企业私有化部署：AgentVerseOS（管理端 + 统一登录）+ 每用户独立 OpenClaw 容器（租户）。

> **命名说明**：产品正式名为 **AgentVerseOS**；部署标识符保留历史 `agentportal` 前缀（systemd 单元 `agentportal-admin`、nginx 容器 `agentportal-nginx`、环境变量 `AGENTPORTAL_HOME`、运行用户 `agentportal`），以兼容存量部署。

## 1. 目录结构（部署根 = 应用目录 AgentVerseOS/）

```
AgentVerseOS/                   # 部署根 = 管理端应用目录，全部资产统一在此
├── deploy/install.sh            # 一键安装脚本（幂等）
├── deploy/*.service.tpl         # systemd 服务模板（安装时渲染实际路径）
├── .env.example                 # 环境变量模板（安装时生成 .env）
├── scripts/
│   ├── apply-tenant-net-rules.mjs   # 宿主防火墙规则（随仓库交付，必需）
│   ├── export-deployment.mjs    # 导出部署包（模板+清单 → assets/deployment/）
│   ├── seed-deployment.mjs      # 新服务器导入部署包（幂等）
│   └── ...                       # 迁移/诊断/种子脚本（运维辅助）
├── assets/deployment/           # 部署包（template.json + packages.json，见 §12）
├── nginx/                       # 统一入口配置（provisioner 自动生成，勿手改）
│   └── agentportal.conf
└── tenants/<用户名>/             # 租户 state 卷（运行时生成，默认在应用目录内）
```

> 部署根可以放任意位置（如 `/opt/agentportal/AgentVerseOS`）。代码内无写死路径：
> 全部由 `AGENTPORTAL_HOME`（默认 = 应用目录自身）派生，可用环境变量覆盖
> （`TENANT_STATE_ROOT` / `NGINX_CONF_PATH` / `NGINX_CONTAINER` 等，见 `.env.example`）。

## 2. 前置条件

| 项 | 要求 |
|---|---|
| 系统 | Ubuntu 22.04+（或同系），x86_64 |
| 软件 | Docker Engine + Compose v2、Node.js **^20.19 / ^22.12 / >=24**（Prisma 7 硬性要求，推荐 22 LTS；`v20.14` 这类版本会在 `prisma generate` 阶段失败） |
| 容量（按 15-25% 并发活跃估算） | 50 人：32G 内存 / 500G 磁盘；200 人：128G / 2T；500 人：256G 或双节点。POC 验证：8G/100G 起步 |
| 网络 | 部署机可拉取 `ghcr.io`（离线环境预先 `docker pull` 租户镜像 + mysql + nginx 镜像） |
| 端口 | `3001`（管理端）、`8890`（统一入口）、MySQL 宿主端口（默认 3306，可改 `DATABASE_PORT`） |
| 模型 | 在管理后台「模型配置」维护平台目录（oc_model），添加后「下发到全部租户」；目录为空时租户不显示任何模型 |

## 3. 快速开始

### 3.1 部署前自检（30 秒）

```bash
cd <应用目录>
node -v                        # 必须 20.19+ / 22.12+ / 24+，否则 prisma 不工作
docker info >/dev/null && echo docker-ok
docker compose version         # 需 v2
docker images | grep -q openclaw && echo 租户镜像就绪 || echo "缺租户镜像（install.sh 会自动准备，离线环境请看 3.3）"
ss -tln | grep -E ':(3001|8890|3306)\b' || echo "端口空闲"
```

Node 版本不够时（nvm）：

```bash
nvm install 22
# 关键：systemd 服务以 agentportal 用户运行，/root/.nvm 对其不可读 → 拷到全局位置
NODE_ROOT="$(dirname "$(dirname "$(nvm which 22)")")"
mkdir -p /opt/node && cp -a "$NODE_ROOT"/. /opt/node/
ln -sfn /opt/node/bin/node /usr/local/bin/node
ln -sfn /opt/node/bin/npm  /usr/local/bin/npm
ln -sfn /opt/node/bin/npx  /usr/local/bin/npx
export PATH=/usr/local/bin:$PATH && hash -r
command -v node && node -v     # 应为 /usr/local/bin/node
```

### 3.2 安装

```bash
# 1. 把仓库放到目标位置，例如 /opt/agentportal
# 2. 一键安装（root 运行；脚本会把应用目录 chown 给 agentportal）
cd /opt/agentportal/<应用目录>
bash deploy/install.sh

# 3. 编辑 .env（数据库密码、TENANT_PUBLIC_HOST、ALLOW_SELF_REGISTER）
vi .env
#    改数据库密码需三处一致：MYSQL_ROOT_PASSWORD / DATABASE_PASSWORD / DATABASE_URL，
#    然后 docker compose down mysql && docker compose up -d mysql && npx prisma migrate deploy

# 4. 重启管理端生效
systemctl restart agentportal-admin
```

> 3306 已被其他 MySQL 占用时：把 `.env` 的 `DATABASE_PORT` 与 `DATABASE_URL` 里的端口一起改成
> `3307`（`docker-compose.yml` 的映射读 `DATABASE_PORT`，容器内仍是 3306），脚本会自动预检并提示。

访问：

- 统一入口（nginx）：`http://<部署机IP>:8890`（管理员与员工同一入口登录使用，登录后从门户进入管理台或自己的租户聊天；
  `/oc/<用户名>/` 是内部反代通道，不提供页面、勿直访）
- 首个管理员：空库时登录页点「初始化系统默认数据」（`admin / Admin123!`，立即改密）；
  或 `ALLOW_SELF_REGISTER=1` 时首个注册者即管理员，受控分发设 0。

### 3.3 安装脚本做的事（全部幂等，可重复执行）

1. 依赖检查：node 版本精确校验（`^20.19` / `^22.12` / `>=24`）、docker、`ss`
2. `.env`：不存在则生成（随机 `TICKET_SECRET` / `PANEL_SECRET_KEY`）；已存在则保留，
   占位或过短密钥自动修正（兼容「先手工 `cp .env.example .env` 再安装」）
3. 端口预检：数据库端口被其他进程占用时**提前报错**，不等到容器起不来
4. **租户镜像提前准备**：本地已有 → 跳过；`dist-images/*.tar.gz` 有离线包 → 自动 `docker load`；
   否则依次尝试 `ghcr.io` / `m.daocloud.io` / `ghcr.nju.edu.cn` 拉取并打回原名（约 1.8GB，可用
   `SKIP_IMAGE_PULL=1` 跳过）。镜像缺失时开通租户会在 `docker run` 里卡满 180s 才超时且容器不创建
5. `npm ci` → 启动 MySQL 容器 → 等待就绪（**上限 180s**，首次 InnoDB 初始化通常 60-120s）
6. `prisma migrate deploy`
7. 创建统一入口 nginx 容器（8890，bind-mount `nginx/agentportal.conf`）
8. 创建运行用户 `agentportal`，并校验 `node` 对该用户**可执行**（nvm 装在 `/root` 下会在此报错）
9. `next build`（**先构建**）
10. `chown` 目录 + 渲染安装两个 systemd 服务并启用（**后启服务**，避免 `next start` 找不到 `.next`）


## 4. 环境变量（.env）参考

| 分组 | 变量 | 说明 |
|---|---|---|
| 根目录 | `AGENTPORTAL_HOME` | 部署根，默认应用目录自身 |
| 数据库 | `DATABASE_URL` 等 7 项 | MySQL；`MYSQL_ROOT_PASSWORD` 必须与 URL 内密码一致 |
| 安全 | `TICKET_SECRET` | 统一入口 ticket 签名密钥（64 hex） |
| 安全 | `PANEL_SECRET_KEY` | 凭据库主密钥（≥32 字符），AES-256-GCM 加密 `oc_secret` 内的 API Key；`install.sh` 首次生成 `.env` 时自动随机，**更换会使既有密文失效** |
| 租户 | `TENANT_IMAGE` | 租户镜像，**必须写固定 tag**（如 `ghcr.io/openclaw/openclaw:2026.11.5`），勿用 `latest`；管理端「镜像升级」页设置的生效镜像（`oc_setting.active_image`）优先于它 |
| 租户 | `TENANT_STATE_ROOT` | 默认 `<home>/tenants` |
| 租户 | `TENANT_PORT_MIN/MAX` | 端口区间，idx=端口-18789 对应 10.44.<idx>.0/24 网段 |
| 租户 | `TENANT_PUBLIC_HOST` | 用户浏览器可达的部署机地址 |
| 租户 | `TENANT_ENTRY_PORT` | 统一入口端口（默认 8890） |
| 模型 | `TENANT_MODEL_*` | 已废弃（不再自动兜底，仅 `scripts/seed-running-model.mjs` 显式导入目录时使用；模型在「模型配置」页维护） |
| nginx | `NGINX_CONTAINER` / `NGINX_CONF_PATH` | 入口容器名 / 配置文件路径 |
| 账号 | `ALLOW_SELF_REGISTER` | 门户自注册开关 |

完整注释见 `AgentVerseOS/.env.example`。

## 5. 架构与网络（勿手改的部分）

- **每租户一个 Docker 容器**：`oc-<用户名>`，独立网络 `oc-net-<用户名>`（10.44.<idx>.0/24），
  state 卷 bind-mount 到 `tenants/<用户名>/`。空闲容器自动 `docker stop` 休眠。
- **nginx 是唯一跨网段实体**：挂入所有租户网络（每网固定 IP 10.44.<idx>.2），
  `auth_request` 校验 ticket 后反代到租户网关。`nginx/agentportal.conf` 由
  provisioner 在每次租户变更时自动重写 —— **手改会被覆盖**。
- **宿主防火墙**：`scripts/apply-tenant-net-rules.mjs` 在 DOCKER-USER 链上 DROP
  跨租户流量，systemd oneshot `tenant-net-rules` 每次开机重放；
  租户变更时管理端进程经 sudoers 即时重放。
- **代理超时**：`agentportal.conf` 的 `location /` 已设 `proxy_read_timeout / proxy_send_timeout 1800s`
  （默认 60s 会让批量下发/长时安装 504）。该配置由 provisioner 生成，手改会被覆盖。

## 6. 标准插件/技能包（统一管控）

平台维护一份「所有租户都该装什么」的清单，避免逐租户手工点击；租户侧只记录安装结果。

- **入口**：租户管理 → 扩展 → 顶部租户选择切到「所有租户」→「标准清单」Tab。
- **数据模型**：
  - `oc_package`：清单条目（`kind=plugin|skill` + `spec`，二者联合唯一），`enabled` 控制是否参与下发；
  - `oc_package_install`：租户 × 条目的状态（`installed|pending|failed` + `error` + `installed_at`），
    删除条目时级联清理。
- **三种操作**：
  1. 加入清单：广场搜索结果、或「直接填来源」输入框点「加入标准清单」；
  2. 批量下发：勾选条目 → 选目标（全部租户或指定租户）→ 下发；
  3. 启动补装：租户容器启动（含休眠唤醒）或新建租户就绪后，管理端自动补装该租户的
     `pending` 条目（后台异步，不阻塞用户登录）。

### 下发语义

| 租户状态 | 行为 | 落库状态 |
|---|---|---|
| 运行中 | 立即安装；同一批插件只重启一次网关，技能无需重启 | `installed` / `failed` |
| 休眠（容器 stopped） | 不拉起容器，只记待办 | `pending` |
| 已装且 spec 未变 | 跳过 | 保持 `installed`（幂等，重复下发秒级返回） |
| 清单条目已停用 | 不参与下发；已装的不自动卸载 | — |
| 安装失败 | 记录 `error`（截断 500 字符），可再次下发重试 | `failed` |

同一租户的安装任务内部串行排队，避免并发写 `openclaw.json` 与网关重启冲突。

### 安装来源

`spec` 按前缀自动识别来源，非 ClawHub 来源自动追加 `--force`（CLI 无 TTY 时会直接拒绝安装）：

| spec 形式 | 来源 | 说明 |
|---|---|---|
| `@scope/name` 或短名 | ClawHub | 默认来源 |
| `npm:包名` / `npm:包名@版本` | npm registry | 插件须符合 OpenClaw 插件规范并声明兼容的插件 API 版本 |
| `git:https://...` | Git 仓库 | 仓库需含 `package.json`（插件）或 `SKILL.md`（技能） |
| `./相对路径` / `/绝对路径` | 本地目录 | 路径须对**容器内**可见 |
| `skills-sh:...` | skills.sh | 技能源 |

> **国内网络**：租户容器内实测 `registry.npmjs.org` 可达但慢（单次约 6s），`github.com` 常不可达，
> `gitee.com` 与 `registry.npmmirror.com` 正常。npm 类插件建议在镜像内预置 registry 镜像，
> Git 类改用 gitee 镜像地址；ClawHub 之外的多为国外源，需按实际网络评估。

### 安装落点

产物落在租户 state 卷内，容器重建/镜像升级不丢；但**新建租户为空**，靠标准清单补装：

```
tenants/<用户名>/.openclaw/
├── extensions/          # ClawHub / npm 插件
├── git/                 # git 来源插件
├── npm/                 # npm 来源插件
└── workspace/skills/    # 技能
```

插件注册信息另存 `tenants/<用户名>/.openclaw/state/openclaw.sqlite`；手工删目录会留下注册残留，
卸载请用容器内 `openclaw plugins uninstall <名称> --force`。

### 运维

```sql
-- 清单
SELECT id, kind, spec, source_type, enabled FROM oc_package ORDER BY kind, spec;

-- 覆盖率：installed / pending / failed
SELECT p.id, p.kind, p.spec,
       SUM(i.status = 'installed') AS installed,
       SUM(i.status = 'pending')   AS pending,
       SUM(i.status = 'failed')    AS failed
FROM oc_package p LEFT JOIN oc_package_install i ON i.package_id = p.id
GROUP BY p.id, p.kind, p.spec ORDER BY p.kind, p.spec;

-- 某租户待办与失败原因
SELECT p.kind, p.spec, i.status, i.error
FROM oc_package_install i JOIN oc_package p ON p.id = i.package_id
WHERE i.tenant_id = '<用户名>' AND i.status <> 'installed';
```

```bash
# 手动触发某租户补装（需管理端登录态 Cookie；运维兜底用）
curl -s -b cookie.txt -H 'Content-Type: application/json' \
  -d '{"action":"fill","tenant":"<用户名>"}' \
  http://127.0.0.1:3001/api/admin/packages
```

批量下发耗时 ≈ 目标租户数 × 单条安装时间（npm/git 来源更慢），前端请求已按 1800s 放宽；
失败条目重跑同一条目即可，已装条目会被跳过。

## 7. 版本升级

租户镜像版本是**固定 tag 拉取，不是 `latest`**（默认 `ghcr.io/openclaw/openclaw:2026.11.5`）。
生效版本按以下优先级决定，创建容器与「镜像升级」重建容器走同一逻辑：

1. `oc_setting.active_image`（管理端「镜像升级」页点「设为生效镜像」后写入）；
2. 未设置时回退 `.env` 的 `TENANT_IMAGE`。

`deploy/install.sh` 启动时会打印实际使用的版本并对 `latest` / 缺 tag 给出告警。
升级步骤：

1. 改 `.env` 的 `TENANT_IMAGE` 到新 tag，并 `docker pull` 该镜像（离线环境提前导入
   `dist-images/*.tar.gz`，install.sh 会自动 `docker load`）；
2. 管理端：更新仓库代码后 `cd AgentVerseOS && bash deploy/install.sh`
   （会重跑依赖/迁移/构建并重启服务）；
3. 到管理端「镜像升级」页确认生效镜像 = 新 tag（该页会写入 `oc_setting.active_image`，
   之后新建租户也用它；若此处仍指向旧版本，仅改 `.env` 不会生效），再点「批量升级」
   或逐租户「重启」重建容器（容器 `restart` 策略 `unless-stopped` 不变；state 卷在
   `tenants/` 与镜像无关，升级不丢数据）。
4. 跨大版本升级 OpenClaw 镜像后，CLI 安装参数可能变化，建议在「标准清单」重新下发一轮
   （已装且 spec 未变的条目会被跳过，成本低）。

## 8. 备份与恢复

- **数据库**：`docker exec admin-system-mysql mysqldump -uroot -p<PASSWORD> --single-transaction admin_system > backup.sql`
  （容器名以 `docker-compose.yml` 为准；若沿用旧库容器请替换为实际名称，如 `ai-admin-mysql`）
- **租户数据**：整体打包 `tenants/` 目录（每个用户一个子目录，即其全部 state，含已装插件/技能）。
- **配置**：`AgentVerseOS/.env` + `nginx/agentportal.conf`（后者可由租户列表重建）。

> 标准清单（`oc_package` / `oc_package_install`）与凭据库（`oc_secret`）都在数据库中，
> 随 mysqldump 一并备份。凭据库密文依赖 `PANEL_SECRET_KEY`，**恢复时必须沿用同一主密钥**，
> 否则密文无法解密。

> **搬库陷阱**：只搬数据库、不搬 `tenants/` 目录时，`oc_package_install` 仍记录 `installed`，
> 但插件/技能产物文件实际不在 → 启动补装/下发会判「已装跳过」，租户缺能力。
> 搬库必须连 `tenants/` 一起搬；做不到则先 `DELETE FROM oc_package_install;` 再重新下发清单。
> 全新部署走 §12 部署包导入路径（空库 + 空 state），不受此影响。

## 9. 常用运维命令

```bash
systemctl status agentportal-admin tenant-net-rules
journalctl -u agentportal-admin -f
docker ps | grep oc-                  # 租户容器
# 查看租户隔离防火墙规则（需 root/sudo）：
iptables -S DOCKER-USER | grep oc- | head
docker exec agentportal-nginx nginx -t && docker exec agentportal-nginx nginx -s reload

# 迁移（部署机无 mysql 客户端时，用 prisma 直接执行 SQL 文件）：
npx prisma db execute --file prisma/migrations/<目录>/migration.sql --schema prisma/schema.prisma

# 租户内查看已装插件/技能：
docker exec -u node oc-<用户名> openclaw plugins list
docker exec -u node oc-<用户名> openclaw skills list
```

## 10. 常见部署问题

| 现象 | 原因 | 处理 |
|---|---|---|
| `Unsupported engine` / `prisma generate` 失败 | Node 版本低于 Prisma 7 要求（如 `v20.14`） | `nvm install 22`，按 3.1 拷到 `/opt/node` 后重跑 `install.sh` |
| `PrismaConfigEnvError: Cannot resolve environment variable: DATABASE_URL` | 没有 `.env`（先手工跑了 `npm ci`） | 直接跑 `bash deploy/install.sh`（脚本先建 `.env`），或手工 `cp .env.example .env` 后重试 |
| `agentportal-admin` 启动即挂，日志 `node: not found` / `Permission denied` | systemd 里的 node 路径在 `/root/.nvm`，`agentportal` 读不到 | 按 3.1 把版本拷到 `/opt/node` 并链到 `/usr/local/bin`，重跑 `install.sh` |
| `docker compose up` 报 `address already in use` | 宿主 MySQL 端口已被占用 | `.env` 的 `DATABASE_PORT` 与 `DATABASE_URL` 同步改 `3307` 后重跑 |
| `MySQL 180s 内未就绪` | 慢盘首次初始化超时，或 `.env` 密码与容器已初始化密码不一致 | `docker logs admin-system-mysql` 看进度；密码改过则 `docker compose down mysql` 后重建 |
| 迁移报 `P1017: Server has closed the connection` | 首次初始化时 entrypoint 的临时服务器（仅开 socket、禁用网络）被误判为就绪，随后关闭 | 已修复（就绪检查改走 TCP）；旧脚本重跑 `bash deploy/install.sh` 即可，MySQL 已就绪，迁移会正常完成 |
| 注册后提示 `gateway 10.44.x.10:18789 health check timeout (180000ms)` | 宿主运行用户 uid（如 998）与容器内 node（uid 1000）不一致，容器写不进 bind-mount 的 state 目录，网关起不来 | 已修复（`install.sh` 优先建 uid/gid 1000；`provision` 用 ACL 给 1000 放权）；已有机器手动：`chown -R <运行用户> tenants && setfacl -R -m u:1000:rwX -m d:u:1000:rwX tenants` 后重新开通 |
| 8890 起不来 / `nginx: [emerg]` | 端口被占，或已存在同名 nginx 容器 | `ss -tlnp \| grep :8890`、`docker ps -a \| grep nginx` |
| `git` 报 `dubious ownership` | `install.sh` 把目录 `chown` 给了 `agentportal` | `git config --global --add safe.directory <应用目录>` |
| `github.com` 拉取/推送超时 | `/etc/hosts` 写死了失效 IP | 删除或更新该条目，或临时用可用 IP 覆盖 |
| 注册后提示 `开通失败：docker run timeout after 180000ms` | 宿主缺租户镜像，`docker run` 卡在拉取上直到超时（容器不会创建，内存/进程无变化） | 跑 `bash deploy/install.sh`（会自动拉取/导入镜像）；离线环境把镜像包放 `dist-images/` 后重跑；完成后 `docker images \| grep openclaw` 确认 |

### 重新安装 / 清空重来

```bash
# 只重跑安装（保留数据，幂等）
bash deploy/install.sh

# 彻底重来：会删除数据库（含标准清单、凭据密文），务必先备份
docker compose down -v
rm -f .env && bash deploy/install.sh
```

> `rm -f .env` 会重新随机 `PANEL_SECRET_KEY`，旧 `oc_secret` 密文将无法解密。

## 11. 交付物清单（给客户的最小集）

```
AgentVerseOS/       （完整目录；nginx/ 可为空，install.sh 会建；node_modules 可不带，
                      install.sh 会 npm ci，需能访问 npm 源；assets/deployment/ 部署包
                      随仓库交付，新服务器导入即得统一配置与清单，见 §12）
```

> 一切运行资产（脚本/nginx 配置/租户卷）都在 AgentVerseOS/ 内统一管理，
> 单目录即完整交付。

## 12. 多模板管理与部署包（新服务器两步部署）

### 12.1 多模板（2026-12-03 定稿：一模板一配置）

模板按场景建（少而精，不按租户建）：`agent_template` 单表 + `name` 唯一，**一个模板 = 一份配置，
保存即覆盖**（无模板内版本历史）；留旧配置 = 「新建模板（从当前复制）」，回滚靠模板切换。
当前活跃模板由 `oc_setting["agent_template.active"]` 指针决定（同 active_image 模式）。

- **入口**：租户管理 → 智能体配置 → 页头「模板管理」区：模板下拉（含活跃标记）+
  「设为当前 / 新建模板（从选中复制）/ 导入 JSON / 导出 JSON / 删除」。
- **表单始终编辑活跃模板**：五个功能表单（模型/插件技能/MCP/智能体/容器）的「所有租户」模式
  自动跟随活跃指针，保存即覆盖该模板；编辑其它模板 = 先选中再「设为当前」。
- **切换活跃 ≠ 自动同步租户**：切指针后对账显示 drifted，需到「配置同步」页显式「同步全部租户」（防误覆盖）。
- **配置同步页可选模板**：下拉选模板后，对账与下发均按选中项；对账以内容 diff 为唯一真相，
  每租户最近同步记录含模板名（`oc_tenant_sync.template_name`）。
- **导入/导出**：导出 JSON = `{name, note, files, filesHash, exportedAt}`（hash 按键序无关的
  稳定序列化计算，往返一致）；导入经同一套 path 级校验，**同名覆盖（UI 先确认）、异名新建**。
  模板不含真实密钥（配置仅 `${NAME}` 引用，保存时强制校验）。

### 12.2 部署包与两步部署

交付包 = `assets/deployment/template.json` + `packages.json`（随仓库进 git，结构见该目录 README）。

**源服务器导出**（配置变更后重新生成）：

```bash
node scripts/export-deployment.mjs     # 活跃模板 + 全部清单 → assets/deployment/
# 或管理端 UI：「智能体配置 → 导出 JSON」「标准清单 → 导出清单」
```

**新服务器部署**（前提：部署时容器通网——ClawHub 国内可达、npm 慢可达、git 源建议用 gitee）：

```bash
bash deploy/install.sh                 # 装系统（依赖/镜像/迁移/构建/服务）
node scripts/seed-deployment.mjs       # 导入部署包（幂等）并设活跃模板
```

然后管理端两步下发 + 录 key：

1. 「配置同步」→ 同步全部租户（管控字段 + 人设；per-tenant 字段不动）；
2. 「标准清单」→ 勾选条目 → 下发全部（运行中立即装，休眠记 pending、下次启动自动补装，新租户开通即装）；
3. 「凭据库」/「模型配置」录入 API Key（部署包不含密钥；`PANEL_SECRET_KEY` 新机重新生成，旧密文不可迁移）。

seed 幂等语义：模板不存在则写入；已存在且内容一致（键序无关比对）跳过；已存在但内容不同也跳过并提示
（不覆盖已有配置，更新走管理端「导入 JSON」）；清单按 kind+spec 查重跳过。
也可纯 UI 完成导入（「导入 JSON」/「导入清单」按钮），不依赖脚本。

> 不做离线资产包：清单下发本身会从 ClawHub/npm/git 在线安装；离线环境需另行评估镜像内预置。
