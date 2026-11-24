# AgentPortal trusted-proxy 全链路 E2E（POC 验证）

> 状态：✅ **已验证通过**（2026-11-24）。证据截图见 `poc-evidence/shot-trustproxy-*.png`。

## 目标

验证生产架构（用户拍板）：**nginx 统一入口 + ticket 验签 + 身份注入 → 每用户独立 OpenClaw
Docker 容器（trusted-proxy 认证、设备自动批准）** 的全链路，零改码（不改容器镜像、不改官方 UI 逻辑）。

链路：
```
员工浏览器 ──▶ nginx :8890
  ├── /            → AI-Admin-System (Next :3001)：登录/管理台/官方 UI 静态(/ui)
  └── /oc/<tid>/   → auth_request 验 ticket → 注入 x-forwarded-user → 租户容器 (trusted-proxy)
```
登录 → handoff 签发短命 ticket(cookie) → 302 到 `/ui/index.html?gatewayUrl=ws://<站>/oc/<tid>/`
→ UI 经 nginx 升级 WS → 容器 trusted-proxy 认证 + 设备自动批准 → 聊天往返。URL 全程无 token。

## 组件

| 组件 | 位置 | 说明 |
|---|---|---|
| nginx 配置 | `AgentPortal/nginx/agentportal.conf` | 统一入口、auth_request、身份注入 |
| handoff 签发 | `src/app/api/chat-handoff/route.ts` | 校验登录+租户权，签 HMAC ticket，302 |
| ticket 模块 | `src/lib/auth/ticket.ts` | HMAC 签发/校验，TTL 120s，cookie `oc_ticket` |
| nginx 验签端点 | `src/app/api/auth/ws-ticket-check/route.ts` | auth_request 子请求，回传 `X-OC-User` |
| 租户容器 | `oc-t1`(18790)、`oc-u99a45759`(18800) | `auth.mode=trusted-proxy`，`deviceAutoApprove` |
| 租户注册表 | `poc/tenants.json` | 每租户 `secret`（nginx 注入 `x-<tid>-secret`） |
| next.config | `next.config.ts` | `allowedDevOrigins`（dev 跨域加载 JS chunk） |

## 三个关键根因（本次定位，务必保留）

1. **`auth_request_set` 必须用 `$upstream_http_*`**
   `auth_request_set $oc_user $http_x_oc_user;` 取的是**主请求的请求头**（永远为空）→
   容器侧 `trusted_proxy_user_missing`。正确写法：
   `auth_request_set $oc_user $upstream_http_x_oc_user;`（取**子请求 upstream 响应头**）。
   （nginx 官方文档：值"may contain variables from the authorization request, such as $upstream_http_*"）

2. **`X-Forwarded-For` 必须用 `$proxy_add_x_forwarded_for`**
   写死 `$remote_addr` 时，宿主本机 curl（remote_addr=172.17.0.1=代理 IP）会被 gateway 判为
   "代理 IP 无法归属"报 `proxy_attribution_required`——这是**测试环境假象**，真实客户端走 VM IP 正常。

3. **独立发布的 UI 需豁免 build 检查：设 `gateway.controlUi.root`**
   官方 UI 若由 Next `/ui` 独立托管（buildId 与容器 gateway 不同），同域连接会被
   `control-ui-build-mismatch` 拒绝。`resolveControlUiBuildMismatch` 对 **配置了 `controlUi.root`
   的"独立构建产物"有意豁免**（见 `server/ws-connection/control-ui-build-admission.ts`）。
   两容器均已设 `gateway.controlUi.root=/app/dist/control-ui`（指向容器自带资产，无 invalid 告警）。
   这正是"UI 独立发布 / 成对发版"产品方向对应的官方机制。

## 验证结果（t1 租户，E2E 脚本 `/tmp/pw-test/e2e-trustproxy.mjs`）

- ✅ 登录（自动解拼图验证码）→ 落 `/admin`
- ✅ handoff 302 → `/ui/index.html`，签 `oc_ticket`
- ✅ UI 加载、WS 升级（nginx 101）
- ✅ 容器日志 `client connected ... auth=trusted-proxy`（user=t1）
- ✅ 容器日志 `trusted-proxy operator device auto-approved user=t1 scopes=operator.approvals,questions,read,write`
- ✅ 协议全通（`⇄ res ✓` agent.identity.get / models.list / sessions.* …）
- ✅ 聊天：发消息 → **收到回复**

### 已知无害 404（UI 独立托管的副产物，不影响功能）
- `/ui/control-ui-config.json`：UI 相对路径探测，官方配置端点在容器侧；UI 实际用 `?gatewayUrl=` 工作。
- `/healthz`：UI 健康探测。
- `/ui/api/users/.../avatar`：头像探测。
（后续若 UI 二开，可把这些探测指向正确端点或忽略。）

## 租户隔离确认
- 登录用户 `t1` 只能 handoff 到自己租户 `t1`；对 `tenant=u99a45759` 不签 ticket（返回空）——符合预期。
- 普通用户 `username === tid` 才放行；`is_admin` 任意租户。

## 环境备注
- nginx 容器 `agentportal-nginx`（nginx:1.31.10，已修复 NGINX2root 系列 CVE），发布 :8890→容器 80。
- dev server :3001（nohup 后台，log `/tmp/ai-admin-dev.log`）。
- 容器 `controlUi.root` 改动在**容器内** `~/.openclaw/openclaw.json`（非镜像），备份 `*.bak-root-*`。
- VM 内存 ~7.9G：同时跑 t1 + u99a + admin 服务可行但偏紧，200 人规模仍需空闲休眠策略。

## 后续（非本次 E2E 范围）
- [ ] UI 二开（fork 换皮 / 砍管理面 / 中文）
- [ ] 空闲休眠策略（idle docker stop + 按需 start）设计与实现
- [ ] 管理端设备审批 / 额度治理模块
- [ ] dev server 持久化（systemd unit）
- [ ] 角色分流：pocuser/t1 访问 /admin 应被拒（admin 页面前端守卫）
