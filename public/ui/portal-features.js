/*
 * portal-features.js — AgentVerseOS 员工端 UI 特性隐藏层（v17, 2026-12-07）
 *
 * 背景：员工端直接托管官方 OpenClaw Control UI。企业内场景按用户要求裁剪：
 *   1) 聊天页右上角：会话访问权限 / 详情 / 面板
 *   2) 左上角：agent 卡片（创建/切换智能体入口）→ 只保留静态 logo，不可点击
 *   3) rail"页面"视图按钮整体隐藏；插件、自动化 做成与"会话"一样的 rail 图标按钮
 *   4) 侧栏：用户(online)视图、搜索
 *   5) 左下角：收件箱
 *   6) 会话列表工具栏：我的会话/负责人（owner 筛选）、活跃（状态/排序筛选）
 *   7) 设置页裁剪（v5, 2026-11-25 用户定案；v12, 2026-11-27 更新）：设置侧栏只保留 个人资料(/settings/profile)、
 *      外观(/settings/appearance，含主题/聊天/侧边栏偏好)；
 *      插件/技能设置统一由管理端维护（v12：/settings/plugins、/settings/skills 移出白名单，
 *      rail"插件"入口移除，顶级 /plugins /skills 路由禁止直达）。
 *      其余全部隐藏；直接访问被隐藏设置路由时重定向到 /settings/appearance。
 *      调试(/debug)、日志(/logs)、用量(/usage) 为顶级路由，直接访问时重定向到首页。
 *      账号说明：平台统一登录走 AI-Admin-System，OpenClaw 侧无独立"账号"页，
 *      个人资料页含身份+访问信息，已覆盖用户所说"个人资料/账号设置"。
 *   8) 页面内容裁剪（v5, 2026-11-26 用户定案，全部对照 2026.11.5 部署 bundle + zh/en locale 验证）：
 *      个人资料页：隐藏 访问权限(#settings-profile-access)、已关联账户(openclaw-model-accounts)、
 *        GitHub 连接(openclaw-github-connections)、使用统计行(跳 /usage)、
 *        身份区 GitHub 账号/Git 共同作者署名/PR 署名 三行；保留 头像/显示名称/关联邮箱 + 个人指令。
 *      外观页：整节隐藏 浏览器标签页图标(含龙虾图鉴)、会话观察器、会话来源(含"管理插件"链接)、
 *        连接、从 tweakcn 导入、会话存储(v6, 用户 2026-11-26 确认)；单行隐藏 "在 OpenClaw 外部打开链接"。
 *        主题节保留（用户明确：主题本身不要去掉，只去里面不要的项）；
 *        保留：主题(背景/字体/强调色)、文字大小、聊天(消息宽度/任务进度)、侧边栏。
 *   9) "询问 OpenClaw"(custodian) 隐藏（v6, 2026-11-26 用户"其他按你说的做"确认）：
 *      dock tab 行 Nae 按钮(文案前缀 询问/Ask) 隐藏；若当前目的地已是 custodian（头部 Mae 标题
 *      也是询问前缀），点击 主页 tab（官方 openDestination('home')）切回。
 *      设置侧栏 custodian 项(/custodian) 由侧栏白名单一并隐藏，深链 /custodian 回首页。
 *  v9(2026-11-26 用户定案)：
 *    - 左下角"与您的主页智能体对话"按钮隐藏（assistantPanel.toggle；官方 bundle 对该按钮
 *      设 aria-label=中文"与您的主页智能体对话"/en "Talk to your Home agent"，部署 bundle 已验证），
 *      与 询问 OpenClaw 同源（都是助手侧边栏入口）。
 *    - 头像"身份和应用菜单"(.sidebar-identity-menu) 隐藏 6 项（按渲染文案匹配，zh/en 均已对照
 *      部署 locale 验证）：更新(Updates，更新可用时前缀匹配 "更新. xxx")、用量(Usage)、
 *      配对设备(Pair device，另有 .sidebar-pair-mobile 类兜底)、获取应用(Get the apps)、
 *      系统繁忙程度(System busyness)、帮助(Help，.sidebar-identity-menu__help 兜底，子菜单=社区链接)。
 *      保留：头像身份行、设置(Settings)、页脚 关于/主题（连接失败时的 重试连接 保留）。
 *    - 退出登录：从右下角悬浮按钮移入该菜单。nginx sub_filter 不再注入 #oc-portal-logout 悬浮按钮
 *      （provision.ts 模板同步修改）；本层在菜单打开时克隆 设置项
 *      (button.oc-menu-item[data-value="command:settings"]，v10)，注入到主列表末尾
 *      （页脚 关于/主题 之前），文案"退出登录"，点击行为与原悬浮按钮一致
 *      （confirm → POST /api/auth/logout → location.replace('/login')）。克隆+去重靠
 *      data-portal-logout-item 标记；菜单每次打开是全新 DOM，无需清理。
 * v7(2026-11-26 用户反馈修复)：外观页残留两处 ——
 *   - 会话观察器：不是独立 h2 section，而是【侧边栏 section 内的 h3 子节】
 *     (模板 uo: div.settings-section__header--subsection > h3.settings-section__heading，
 *      组件 J(co) 挂载在 sidebar section 末尾，部署 bundle @71693 已验证)。
 *     v6 只按 h2 匹配 section → 漏网。v7 新增 h3 子节隐藏：隐藏 h3 头部 +
 *     其后所有兄弟元素（直到下一个 .settings-section__header 或 section 末尾），
 *     侧边栏的 实时活动/删除确认 保留。
 *   - 龙虾图鉴：不是 tabIcon 内的选项残留，而是独立 section
 *     (h2 标题 = quickSettings.appearance.lobsterdex = 龙虾图鉴/Lobsterdex，
 *      由 lobsterdex 品牌开关控制渲染，@60118 已验证)。v6 隐藏集没这个标题 → 漏网。
 *     v7 把 龙虾图鉴/Lobsterdex 加入 section 隐藏集。
 *
 * 保留：新建对话、home 按钮、侧栏"会话"视图。退出登录按钮见 v9：已移入头像菜单。
 * v8(2026-11-26 用户定案)：设置侧栏再减两项 ——
 *   - 搜索框 div.settings-sidebar__search[role=search] 整块隐藏（功能裁剪后条目少，不需要搜索）；
 *   - 顶部智能体选择器 div.settings-sidebar__agent > openclaw-agent-select 整块隐藏
 *     （单默认智能体，不需要切换）；
 *   - 白名单恢复 /settings/skills(技能)、/settings/mcp(MCP) 两项（用户需要）。
 *
 * ⚠ 版本映射（重要）：本文件的选择器必须对照【实际部署的 UI 版本】，
 * 当前部署 = 2026.11.5（public/ui/assets/ 的 build-id），不是 2026.11.7 参考 fork。
 * 2026.11.5 与 2026.11.7 的 rail 结构不同：
 *   - 2026.11.5：rail 视图组 = 页面(pages) / 会话(sessions) / 用户(online) 三个一级按钮
 *     button[data-navigation-view="pages"|"sessions"|"online"]；
 *     "页面"点击后侧栏切换到页面列表（.sidebar-pages，含 .sidebar-zone-entry
 *     + .sidebar-pages__pin 钉按钮）。无"⋯更多"弹层（data-rail-more 不存在）。
 *   - 2026.11.7：rail 无 pages 视图，改用 data-rail-more 按钮 + 弹层。
 * v2/v3 曾按 2026.11.7 结构实现（自动钉 / 弹层代理），在部署版上完全没命中，
 * 用户看不到任何变化。v4 全部按 2026.11.5 部署 bundle 验证后重写。
 *
 * rail 插件/自动化按钮的点击实现（无闪烁、无整页刷新）：
 *   官方 bundle 自带客户端导航模式（app 内部 x9 助手同款）：
 *     history.pushState({}, "", url); window.dispatchEvent(new PopStateEvent("popstate"));
 *   app 的 router 监听 window popstate → 重新解析 location → 客户端路由切换。
 *   路由表（部署 bundle 已验证）：cron → path "/automations"（alias "/cron"），plugins → "/plugins"。
 *   官方钉按钮在 sidebarSnapshot 模式下 disabled（部署 bundle 已验证
 *   `w(o, "disabled", !!e.host.sidebarSnapshot)`），所以不用官方钉，纯 DOM 注入。
 *
 * 升级 public/ui 官方产物时本文件保留、不受影响；官方大版本后必须重新对照
 * 部署 bundle 复查 class 名与结构（v2/v3 的教训：不能只看参考 fork 源码）。
 *
 * v11(2026-11-26 用户定案) 新增：
 *   A) 右侧边栏默认展开：topbar「面板」按钮(button[aria-label="面板"/"Panels"]，
 *      locale chat.sessionHeader.panels，点击=onToggleSidePanel) 加载后自动点一次；
 *      开关按会话持久化到 settings.sidebarSessionLayouts，用户之后手动关不强制重开。
 *   B) 会话菜单裁剪：data-value 命中（普通项 id=kind，子菜单项 id="submenu:<view>"，
 *      部署 bundle session-menu-view/menu-runtime 已验证，语言无关）；
 *      跨会话消息传递块为 content 项无 data-value → 按 .session-menu__communication 隐藏。
 *   C) 删除项提级（v16 定稿）：官方菜单 单选态 delete 在「高级」子菜单（嵌套 overlay，trigger
 *      data-value="submenu:advanced"）；多选态才在顶层。v16 直接把官方 delete 【节点】
 *      移动到根层「高级」之后（原位置不再有该项），节点与其 Solid 处理器一并保留。
 *      ⚠ v11.1~v15 曾是「克隆顶层项 + 脚本代点官方项」——cloneNode 不复制处理器，
 *      只能由 JS 再去 click 官方节点，而那一刻菜单常已重建（节点脱离文档）→ 点击无效、
 *      无确认框也无 sessions.delete 请求（用户 2026-12-02 实测）。移动原生节点可根治。
 *      ⚠ 关键事实（2026-11-27 对照 rA 渲染器源码复核）：嵌套子菜单 surface 是根面板的 DOM
 *      后代，且其内容（fork/复制详情/消息传递/delete）在根菜单打开时【立即渲染】（嵌套 rA 继承
 *      根 lazy=false，并非"lazy 首开才建"）→ 任何 panel.querySelector('[data-value="delete"]')
 *      都会命中嵌套官方 delete。v11 的 hasFork&&del 去重分支因此恒真（官方 delete 被隐藏），
 *      同时注入被 !del/守卫挡死 → 删除项整个消失（用户 2026-11-27 反馈）。
 *      v11.1：根层作用域判定（closest(".oc-overlay")===panel）——嵌套官方 delete 隐藏去重，
 *      多选态判断/注入守卫只看根层 delete。
 *      点击链（v16）：用户直接点被提升的官方节点 → runAction('delete') → actionDisabled →
 *      官方确认框 → sessions.delete。不再有代点/重试/keydown 兜底。官方判定不可删时
 *      runAction 静默 return（data-disabled=true）→ 本层置灰 + toast 说明。
 *      多选态不移动（根层已有官方 delete）。
 *      不直接调 gateway API：确认框/延迟删除/回滚都走官方 onAction 链，避免行为分叉。
 *   F) v11.1 补裁（用户 2026-11-27 反馈）：「移至分组…」（根层 submenu:group 入口，其内
 *      move-to-group:<name> 与 new-group 的 radio 项在嵌套 surface，入口隐藏即不可达）
 *      与「归档会话」（根层 toggle-archived，id=kind）加入 HIDE_CSS。
 *   D) 创建者信息去除：owner-chip 的 title 属性是 JS 动态写入（"创建者：X"），
 *      每 tick 清除 + CSS pointer-events 去 hover；hovercard 的 attribution 块 CSS 隐藏。
 *   E) 隐藏路由拦截：页面视图已裁，/activity 等顶级页面路由直达 → /chat。
 *
 * v10 部署 bundle 已验证的选择器（2026.11.5, public/ui/assets/，rA 菜单渲染器）：
 *   - 菜单面板 div.oc-overlay.oc-menu.sidebar-customize-menu.sidebar-identity-menu（打开时挂载，popover）
 *   - 菜单项 button.oc-menu-item.sidebar-customize-menu__item[data-value="command:xxx"]
 *     （data-value=项 id，语言无关；项 id 清单见 v10 代码块注释）
 *   - 项内：.oc-menu-item__icon（图标包裹）> span.nav-item__icon > svg；
 *     文案 span.sidebar-customize-menu__text；.oc-menu-item__details（快捷键，可无）
 *   - 分隔线 div.sidebar-customize-menu__separator；身份头 class sidebar-identity-menu__header
 *   - 页脚 group 容器 .sidebar-identity-menu__footer（关于 command:about + 主题 command:theme，保留）
 *
 * v11 部署 bundle 已验证的会话菜单结构（session-menu-view/menu-runtime/rA，2026.11.27 逐行确认）：
 *   - 宿主元素 <openclaw-session-menu>（每会话行/聊天头各一，关闭时内部整体卸载，重开重建）
 *   - 根面板 = 单一元素 div.oc-overlay.oc-menu.session-menu__panel[popover="manual"][role="menu"]
 *     （panelClass 合并进 surface class；原生 popover，top-layer 渲染，DOM 位置不变）
 *   - 普通菜单项 button.oc-menu-item.session-menu__item[data-value=<id>]，id：
 *       普通项 = kind（rename/fork/toggle-pin/toggle-unread/delete/…）；
 *       子菜单项 = "submenu:<view>"（非 compact）/ "compact:open-<view>"（compact 态）
 *   - 根层（非 compact）：[primary: pin/rename/已读/复制链接/移云] → 分隔 →
 *     [organization: 分配给/移组/分区/…/休眠] → [插件] → [开PR/停云worker] →
 *     单选态尾段 = "高级"子菜单 trigger；多选态尾段 = 官方 delete（顶层）
 *   - 子菜单 = 嵌套 overlay：trigger 按钮（oc-menu-item oc-menu-item--submenu，普通 onClick，
 *     合成 click 可打开）+ 独立 surface div.oc-overlay.oc-menu[popover]，渲染为根 surface 的
 *     DOM 后代（嵌套 rA 根 div 内、trigger 同层）；⚠ 内容在根菜单打开时立即渲染（嵌套 rA 继承
 *     根 lazy=false），菜单一开 DOM 恒在（嵌套 popover 处于 closed 隐藏态），随父菜单关闭整体卸载
 *   - advanced 子菜单内容：图标颜色/分叉(fork)/复制详情/在…打开(条件)/消息传递块/
 *     involving-me 切换(条件)/分隔/删除(data-value="delete")；唤醒(wake)在根层 organization
 *     段（休眠会话才出现，保留可见）；delete 禁用条件 = !deleteAllowed（disabled 属性）
 *   - 点击链：项 button 的 onClick → onSelect(id) → controller.handleSelect → qe 表含 "delete"
 *     → runAction({kind:"delete"}) → onAction → 官方确认框；keydown 链：surface capture
 *     keydown → handleKeydown（"d"→delete，"f"→fork，非修饰键、非 input 上下文）
 *   - ⚠ v9 教训：.session-menu__* 类名在 2026.11.5 部署 bundle 中【不存在】（那是别的组件的命名），
 *     v9 的 gate 永远不命中 → 隐藏与退出登录注入全部失效（2026-11-26 用户反馈后 v10 重写）。
 *   - "与您的主页智能体对话"按钮 = button.shell-chrome-controls__button.shell-chrome-controls__home
 *     （模板 jC，aria-label=assistantPanel.toggle 设在 button 上）；CSS 按 aria-label + class 双保险隐藏。
 *     ⚠ rail 底部身份入口按钮的同文案 aria-label 设在内层 span 上，button[aria-label=...] 不会误中它。
 *
 * 部署 bundle 已验证的选择器（2026.11.5, public/ui/assets/）：
 *   - nav.sidebar-rail / .sidebar-rail__views / .sidebar-rail__button / .sidebar-rail__pins
 *   - button[data-navigation-view="pages"|"sessions"|"online"]
 *   - button.sidebar-rail__button.sidebar-brand__search  (rail 搜索)
 *   - .sidebar-pages .sidebar-zone-entry[data-sidebar-entry]  (页面列表条目)
 *   - .sidebar-pages__pin (钉按钮, snapshot 模式 disabled)
 *   - a.nav-item / .nav-item__text (页面条目链接)
 *   - 聊天页/工具栏选择器沿用 v2（用户已确认生效）：
 *     .chat-pane__sharing-trigger .chat-details-toggle .chat-pane__panels-toggle
 *     .sidebar-agent-card .sidebar-issues-button
 *     .sidebar-session-owner-filter button.sidebar-session-sort
 *   - .settings-sidebar__item (a, 带 href) / .settings-sidebar__group / __item-label
 *   - 设置 section: section.settings-section > h2.settings-section__heading（标题文本在 h2 内）
 *     外观页浏览器标签页图标 section 另有 class settings-tab-icon（2026.11.5 bundle 验证）
 *   - 设置行: .settings-row(--toggle/--nav/--stacked) 内 .settings-row__title（标题 span/summary）
 *   - 个人资料页: #settings-profile-access / openclaw-model-accounts / openclaw-github-connections
 *   - dock/assistant panel: .assistant-panel-tab（Nae tab 按钮 = 每个可用目的地一个；
 *     Mae 头部标题按钮同时带 rail-header__title）；home tab 文案 主页/Home，
 *     custodian tab 文案 询问 OpenClaw/询问 {brand}/Ask OpenClaw/Ask {brand}（ap() 函数）
 *   ⚠ 教训（v5→v6）：设置侧栏里 debug→/debug、logs→/logs、custodian→/custodian 是【顶级路由】，
 *     不以 /settings 开头；v4/v5 的 trim 只处理 /settings/* 前缀导致漏网。v6 改白名单：
 *     凡带 href 且不在 KEEP_SETTINGS_PATHS 的设置侧栏项一律隐藏。
 *   文案对照 zh-CN-D7ULCSFD.js + locale-namespace-zh-CN-profilePage/configView + en 默认值。
 *
 * v12(2026-11-27 用户定案，取代 v11.4) 左侧栏 Qwen/DeepSeek 式改造（对照 2026.11.5 部署 bundle 验证）：
 *   用户原话：“我要的是我们左边这个的栏，原生就是没有的，所以要自己做，像千问、deepseek
 *   的对话左侧都是可以打开来的，我们现在只能打开对话列表”。v11.4 误在官方右侧面板上做工
 *   （该功能是裁剪隐藏项）→ 本版撤销右侧面板全部增强，改做左侧 rail：
 *   A) rail 可展开/收起：.shell 加 portal-rail-expanded 类（默认展开，localStorage
 *      portal.railExpanded 持久化）；收起态 = 官方 52px 纯图标，展开态 = 200px 图标+完整名称。
 *   B) 按钮完整名称：labelRailButtons() 从 tooltip describe→aria-label/title 提取
 *      （新会话 a.sidebar-new-session / 视图 button[data-navigation-view] / 本层注入的
 *      插件、自动化 button[data-portal-rail-btn]），注入 span.portal-rail-label；
 *      收起态 display:none，展开态显示。（搜索/主页按钮是裁剪隐藏项，不命名。）
 *   C) 顶部品牌 = 官方智能体 chip 改造（v13 改）：rail 首位官方 agent card（智能体头像，
 *      后台可换）保留，展开态把官方隐藏的 .sidebar-agent-card__text 放开，JS 把名称
 *      槽（.sidebar-agent-card__name-text）重写为 "AgentVerseOS"（幂等，官方改名才重渲染）；
 *      不再注入独立 favicon 品牌块（v12 的 portal-rail-brand 已删）。
 *   D) 展开/收起切换钮：portal-rail-toggle 注入 rail 末尾（收起态 36px chevron 图标钮，
 *      展开态整行图标+收起/展开文案）。
 *   E) 列表收起后再展开：不注入按钮（v13 曾注入 portal-rail-listtoggle，用户 2026-11-27
 *      验收后要求删除——与官方 rail「会话」视图按钮重复，页面上出现两个会话列表入口）。
 *      官方视图按钮点击自带 onToggleSidebar 展开逻辑，普通浏览器可用，保留官方入口即可。
 *   F) 展开态 footer 显示用户名（v13 新增）：官方 rail 把 .sidebar-identity-card__text
 *      clip-path 成 1px（DOM 里本来就有用户名 marquee）→ 本层展开态解除 clip 并整行排布；
 *      __gateway 子项（可能暴露租户网关名）隐藏。
 *   关键布局机制（部署 bundle 已验证）：.shell grid = var(--shell-nav-width) minmax(0,1fr)；
 *      .shell 基础 --shell-nav-expanded-width:258px；shell--nav-collapsed（官方列表收起态）
 *      时官方 CSS 把 --shell-nav-width 写回 52px + .shell-nav clip-path 裁到 52px。
 *      rail 自身宽 = var(--shell-nav-rail-width,52px)。
 *      → 本层用高特异性类规则覆盖（不动官方变量，避免与 JS 内联值/clip 冲突）：
 *      portal-rail-expanded + nav-collapsed → --shell-nav-width:200px（仅 rail）；
 *      portal-rail-expanded + 列表展开 → --shell-nav-width:calc(200px + (258px - 52px))
 *      （rail 200 + 列表保持原 206 宽）；.shell-nav 宽同步 --shell-nav-width 并解除 clip。
 *      官方 nav 展开/收起（列表面板开关）不受影响，两层状态正交。
 *   ⚠ 右侧面板保持隐藏（v11 决策）：ensureRightPanelClosed() 加载时若检测到
 *      sidebar-region--open（v11 自动展开写入的 per-session 持久化 settings）则程序化
 *      click 官方隐藏 toggle 走官方 handler 关闭并回写 closed，用户无再开入口。
 *
 * v14(2026-12-02 用户定案) 三项变更：
 *   A) 品牌统一 AgentVerseOS：document.title 替换（OpenClaw/AgentPortal → AgentVerseOS）、
 *      rail 智能体卡名称槽 → AgentVerseOS。
 *      ⚠ 头像不在本层改：2026-12-02 用户定案走管理端「智能体配置 → 身份 → 头像」
 *      （identity.avatar = /ui/agentverse-logo.svg），本层不得用 CSS 覆盖/隐藏官方
 *      头像节点（v14 初版用 background+visibility:hidden 覆盖，导致侧栏出现空白圆圈）。
 *   B) 聊天模型选择器裁剪：账号区（section.chat-controls__provider-model-group 内
 *      .chat-controls__account-heading / [data-chat-account-option]，部署 bundle
 *      chat-model-picker-panel 已验证）整块隐藏；“管理模型”入口隐藏（空模型目录时的
 *      [data-chat-model-setup] = chat.modelControls.emptyModelsAction +
 *      .chat-controls__model-catalog-action + provider 行齿轮 [data-chat-model-provider-settings]）。
 *      模型本身由管理端“模型目录”统一维护，员工端不需要这些入口。
 *   C) 路由由黑名单改白名单（用户反馈：/ui/systems 等隐藏功能仍能直链进入）。官方路由表
 *      （control-ui-connection 已验证）：/activity /apps /custodian /dashboard /dashboards
 *      /debug /logs /meetings /memory-import /plugin /plugins /portals /skills /systems
 *      /templates /terminal /usage /workboard /worktrees /cloud-workers + /settings/* 其余项。
 *      本层只放行 ALLOWED_ROUTES（首页/会话/新建/自动化），其余一律重定向；
 *      服务端另有 nginx 302 兜底（provision.ts 模板），改配置后无需依赖 JS。
 *
 * v17(2026-12-07 用户定案) 两项变更（用户反馈：隐藏页面仍能经 + 菜单进入；
 *      + 菜单的技能/插件应改成"引用"，不给用户管理能力）：
 *   A) 补上 pushState 应用内导航漏洞。v14 路由白名单只盯 popstate（前进/后退）+ 整页
 *      加载（nginx 302），但官方应用内导航（点菜单项/命令面板/侧栏链接）走
 *      history.pushState/replaceState——不产生 HTTP 请求、不触发 popstate，+ 菜单
 *      "管理 Skills"(data-value=manage-skills, href→/ui/skills)、"管理插件"(→/ui/plugins)
 *      正是这么跳进隐藏页的。现在本脚本在 <head> defer 注入、先于 app 模块执行，
 *      顶层即 patch history.pushState/replaceState：目标不在白名单 → 改写为
 *      /settings/appearance（settings 系）或 /chat（其余），一次性覆盖所有应用内
 *      导航来源（含官方以后新增的入口）。popstate 守卫 + nginx 302 保留不动。
 *   B) + 菜单 技能/插件「管理」→「引用」（千问式）。
 *      官方 bundle（chat-composer-plus-menu-content-*.js, 2026.11.5 已核对）：
 *      Skills 视图列表项 data-value="skill:<key>"（点击=为本会话开关该技能=管理）；
 *      插件(connectors=MCP 服务器，zh 标签"插件")视图列表项 data-value="server:<name>"
 *      （点击=展开 per-tool 开关组，也是管理）；页脚 manage-skills / manage-plugins /
 *      add-server 均为管理入口。v17 注入层处理：
 *      1) tick 隐藏三个管理项 + 其前方分隔线（官方重渲染会恢复，tick 每帧重跑）；
 *      2) document capture 阶段拦截 skill:/server:/tool: 项点击（capture 先于 app 的
 *         目标处理器，preventDefault+stopPropagation 挡掉官方开关行为），改为向输入框
 *         插入 "使用技能：<名> " / "使用插件：<名> " 引用文本 + 聚焦输入框 + 关菜单；
 *      3) server 展开的子项（tool 开关组）只在展开后渲染——顶级点击已被拦截，
 *         官方展开永不触发，子项天然不可达；
 *      4) 发送后智能体看到"使用技能：xxx"即按名匹配 available_skills 加载对应技能
 *         （OpenClaw 技能按名称/描述匹配，无需官方重建）。
 */
(function () {
  "use strict";

  var BASE = (document.documentElement.getAttribute("data-openclaw-control-ui-base-path") || "/ui").replace(/\/+$/, "");

  // 页面导航要隐藏项（zh 为主，en 兜底）。"会话"只匹配 .nav-item 文案（页面列表里的会话路由），
  // 侧栏"会话"视图是 button[data-navigation-view="sessions"]，不在这里隐藏。
  var HIDE_NAV_TEXT = new Set([
    "动态", "会话", "会议", "门户", "系统", "仪表盘", "应用", "用量",
    "Activity", "Sessions", "Meetings", "Portals", "Systems",
    "Dashboards", "Apps", "Usage",
  ]);

  var HIDE_CSS = [
    // 1) 聊天页右上角
    ".chat-pane__sharing-trigger,.chat-pane__sharing-menu,.chat-pane__draft-indicator",
    ".chat-details-toggle,.chat-details",
    ".chat-pane__panels-toggle",
    // 2) rail 视图：用户(online) + 页面(pages)；会话(sessions) 保留
    'button[data-navigation-view="online"]',
    'button[data-navigation-view="pages"]',
    // 3) 搜索 + 收件箱
    ".sidebar-brand__search",
    ".sidebar-issues-button",
    // 4) agent 卡片 → 静态 logo
    ".sidebar-agent-card__chevron,.sidebar-agent-card__menu-unread",
    // 5) 会话列表工具栏：负责人/我的会话（owner picker）+ 活跃（状态筛选）；保留 新建对话
    ".sidebar-session-owner-filter",
    "button.sidebar-session-sort",
    // v8: 设置侧栏搜索框 + 顶部智能体选择器（部署 bundle settings-sidebar-shell 已验证）
    ".settings-sidebar__search",
    ".settings-sidebar__agent",
    // v9/v10: 左下角"与您的主页智能体对话"按钮（官方 bundle 对该 button 元素设 aria-label，zh/en 已验证；
    // v10 另加 shell-chrome 专属 class 双保险，部署 bundle 模板 jC 已验证；rail 身份入口的
    // 同文案 aria-label 在内层 span 上而非 button 上，不会被误中）
    'button[aria-label="与您的主页智能体对话"]',
    'button[aria-label="Talk to your Home agent"]',
    "button.shell-chrome-controls__home",
    // v11: 会话菜单裁剪 —— data-value=菜单项 id（部署 bundle session-menu-view/menu-runtime 已验证，
    // 普通项 id=kind，子菜单项 id="submenu:<view>"，语言无关）
    '[data-value="copy-session-link"]',   // 复制链接
    '[data-value="move-session"]',        // 迁移到云端…
    '[data-value="submenu:assign-owner"]',// 分配给…
    // v11.1（2026-11-27 用户反馈补裁）：
    '[data-value="submenu:group"]',       // 移至分组…（根层子菜单入口；内部 move-to-group:<name>/
                                          //   radio 项在嵌套 surface，入口隐藏即不可达）
    '[data-value="toggle-archived"]',     // 归档会话/取消归档（根层普通项，id=kind，单选尾段/多选 primary 尾段）
    '[data-value="submenu:collections"]', // 添加到分区
    '[data-value="submenu:snooze"]',      // 暂时休眠
    '[data-value="submenu:copy"]',        // 高级子菜单：复制详情
    // 注：[data-value="wake"]（休眠会话的"唤醒"）保留可见 —— 是休眠会话唯一恢复入口，
    // 勿加回此列表（v11.1 移除了原 wake 条目以消除与补丁样式的 !important 矛盾；
    // 下方 portal-features-css-v11 补丁保留作双保险）
    // 跨会话消息传递块：content 类项无 data-value，按 class 命中（h3 标题+行控件整体）
    ".session-menu__communication",
    // 会话行 hover 归档按钮（部署 bundle 模板 data-sidebar-session-archive 已验证）
    "[data-sidebar-session-archive]",
    // 会话 hover 卡片的创建者 attribution 区块
    ".hovercard__attribution",
    // v14(2026-12-02)：模型选择器 —— 账号区整块（:has 精准命中 section 根，子项列全兜底）、
    // “管理模型”入口（空目录 setup 动作 / 模型目录动作 / provider 行齿轮）
    ".chat-controls__provider-model-group:has(.chat-controls__account-heading)",
    "[data-chat-account-selection]",
    ".chat-controls__account-heading",
    "[data-chat-account-group-toggle]",
    "[data-chat-account-option]",
    ".chat-controls__provider-settings",
    "[data-chat-model-provider-settings]",
    ".chat-controls__model-catalog-action",
    "[data-chat-model-setup]"
  ].join(",") + "{display:none !important}";

  var STATIC_CSS = [
    ".sidebar-agent-card{pointer-events:none !important;cursor:default !important}",
    ".sidebar-agent-card:hover{opacity:1 !important}",
    // v11: tabstrip 标签名完整显示（官方默认 max-width:220px 截断）
    ".tabstrip-tab__label{max-width:none !important}",
    // v11: 会话行创建者 chip 去 hover 交互（title 属性由 JS 观察器移除，见 stripOwnerTitles）
    ".session-owner-chip{pointer-events:none !important}",
    // v12: 左侧栏 Qwen 式展开（portal-rail-expanded 类由 JS 加到 .shell，默认展开、
    // localStorage portal.railExpanded 持久化）。官方布局机制：.shell grid 首列宽 =
    // --shell-nav-width（base 258px；shell--nav-collapsed 时官方把 --shell-nav-width 写回
    // 52px + .shell-nav clip 裁到 52px + 列表隐藏）。官方收起态 clip 规则特异性 (0,4,0)
    // 高于本层普通规则 → 关键覆盖必须 !important（用户 2026-11-27 报告：收起列表后 rail
    // 只剩 52px 一条边，根因即此）：
    ".shell.portal-rail-expanded:not(.shell--mobile-nav){--portal-rail-expanded-width:200px;--shell-nav-width:var(--portal-rail-expanded-width)!important;transition-property:grid-template-rows,grid-template-columns;transition-duration:.18s;transition-timing-function:ease}",
    ".shell.portal-rail-expanded:not(.shell--nav-collapsed):not(.shell--mobile-nav){--shell-nav-width:calc(var(--portal-rail-expanded-width) + (var(--shell-nav-expanded-width) - var(--shell-nav-rail-width)))!important}",
    ".shell.portal-rail-expanded:not(.shell--mobile-nav) .shell-nav{width:var(--shell-nav-width)!important;clip-path:inset(0)!important;transition:width .18s ease,clip-path .18s ease}",
    ".shell.portal-rail-expanded:not(.shell--mobile-nav) .sidebar-rail{flex:0 0 var(--portal-rail-expanded-width);align-items:stretch;padding:8px 8px;transition:flex-basis .18s ease}",
    ".shell.portal-rail-expanded:not(.shell--mobile-nav) .sidebar-rail__views{align-items:stretch}",
    ".shell.portal-rail-expanded:not(.shell--mobile-nav) .sidebar-rail__create{width:auto;border-bottom:0;padding-bottom:0}",
    ".shell.portal-rail-expanded:not(.shell--mobile-nav) .sidebar-rail__views>openclaw-tooltip{display:block;width:100%}",
    ".shell.portal-rail-expanded:not(.shell--mobile-nav) .sidebar-rail__views>.sidebar-rail__button{width:100%}",
    ".shell.portal-rail-expanded:not(.shell--mobile-nav) .sidebar-rail__views .sidebar-rail__button{width:100%;min-width:0;height:36px;flex:0 0 auto;justify-content:flex-start;gap:10px;padding:0 10px;border-radius:10px}",
    ".shell.portal-rail-expanded:not(.shell--mobile-nav) .sidebar-rail__create .sidebar-new-session{width:100%;min-width:0;height:36px;flex:0 0 auto;margin:0;justify-content:flex-start;gap:10px;padding:0 12px;border-radius:10px}",
    // rail 按钮名称（labelRailButtons() 注入）：收起态隐藏，展开态显示
    ".sidebar-rail .portal-rail-label{display:none;font-size:13px;line-height:1.2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}",
    ".shell.portal-rail-expanded:not(.shell--mobile-nav) .sidebar-rail .portal-rail-label{display:inline}",
    // v13: 顶部品牌 = 官方智能体卡（logo 是后台管理的智能体头像，可换）——展开态放开
    // 官方 rail 隐藏的 .sidebar-agent-card__text（0,5,0 > 官方 .sidebar-rail 规则 0,2,0），
    // 按钮整行化（头像+文字）；名称槽文字由 brandAgentCard() 重写为 "AgentVerseOS"
    ".shell.portal-rail-expanded:not(.shell--mobile-nav) .sidebar-rail .sidebar-agent-card{width:100%;max-width:100%}",
    ".shell.portal-rail-expanded:not(.shell--mobile-nav) .sidebar-rail .sidebar-agent-card__main{flex:0 0 auto;width:100%;min-width:0;height:36px;justify-content:flex-start;gap:10px;padding:0 10px}",
    ".shell.portal-rail-expanded:not(.shell--mobile-nav) .sidebar-rail .sidebar-agent-card__text{display:flex;flex-direction:row;align-items:center;gap:0}",
    // v13: 「会话列表」开关钮已按用户要求删除（与官方 rail「会话」视图按钮重复，保留官方）
    // v13: 展开态 footer 显示用户名——官方 rail 把 .sidebar-identity-card__text clip 成 1px
    // （DOM 里本就有用户名 marquee）→ 解除 clip 改行排布；__gateway（租户网关名）不对外暴露
    ".shell.portal-rail-expanded:not(.shell--mobile-nav) .sidebar-rail .sidebar-footer-bar{width:100%;min-width:0;flex-direction:column;align-items:stretch}",
    ".shell.portal-rail-expanded:not(.shell--mobile-nav) .sidebar-rail .sidebar-identity-anchor{width:100%;min-width:0;flex:0 0 auto;height:36px}",
    ".shell.portal-rail-expanded:not(.shell--mobile-nav) .sidebar-rail .sidebar-identity-card{width:100%;min-width:0;justify-content:flex-start}",
    ".shell.portal-rail-expanded:not(.shell--mobile-nav) .sidebar-rail .sidebar-identity-card__text{clip-path:none;width:auto;height:auto;position:static;overflow:hidden;flex-direction:row;align-items:center;gap:6px}",
    ".shell.portal-rail-expanded:not(.shell--mobile-nav) .sidebar-rail .sidebar-identity-card__gateway{display:none}",
    // 展开/收起切换钮（injectRailToggle 注入 rail 末尾）：收起态 36px 图标钮（与 rail 按钮同款尺寸变量）
    ".portal-rail-toggle{flex:0 0 var(--sidebar-rail-control-size,36px);width:var(--sidebar-rail-control-size,36px);min-width:var(--sidebar-rail-control-size,36px);height:var(--sidebar-rail-control-size,36px);min-height:var(--sidebar-rail-control-size,36px);color:var(--sidebar-rail-control-color,inherit);background:0 0;border:0;border-radius:12.5px;justify-content:center;align-items:center;margin:0;padding:0;cursor:pointer;display:flex;transition:background-color .15s}",
    ".portal-rail-toggle:hover{background:var(--sidebar-rail-hover-surface,rgba(0,0,0,.06))}",
    ".portal-rail-toggle svg{width:19px;height:19px;flex:none}",
    ".shell.portal-rail-expanded:not(.shell--mobile-nav) .portal-rail-toggle{width:100%;min-width:0;height:36px;flex:0 0 auto;justify-content:flex-start;gap:10px;padding:0 10px;border-radius:10px}",
    // 展开/收起动画对称（官方 grid 原本无 duration；同特异性+晚于官方样式表 → 覆盖生效）
    ".shell--navigation-rail:not(.shell--mobile-nav){transition-property:grid-template-rows,grid-template-columns;transition-duration:.18s;transition-timing-function:ease}",
    ".sidebar-rail{transition:flex-basis .18s ease}"
  ].join("\n");

  // 设置页裁剪（v5）：按 href 路由路径匹配，语言无关（部署 bundle 已验证的路由表）
  // v12(2026-11-27 用户定案)：插件/技能设置统一由管理端维护，用户端隐藏
  // （/settings/plugins、/settings/skills 移出白名单；顶级 /plugins /skills 路由禁止直达）
  // v13(2026-11-27 用户定案)：MCP 同性质，一并隐藏（/settings/mcp 移出白名单；顶级 /mcp 禁止直达）
  var KEEP_SETTINGS_PATHS = new Set([
    "/settings/profile",
    "/settings/appearance"
  ]);

  // v14(2026-12-02 用户定案)：路由改白名单（取代原来的 BLOCKED_TOP_PATHS/BLOCKED_CHAT_PATHS 黑名单）。
  // 原因：黑名单靠人工维护，官方路由表新增/遗漏一项（如 /systems）时直链就能进被隐藏的功能。
  // 现在只放行员工端保留的页面，其余（/systems /activity /apps /meetings /portals /dashboards
  // /dashboard /templates /terminal /debug /logs /usage /custodian /plugins /plugin /skills
  // /worktrees /workboard /cloud-workers /memory-import /settings/* 其余项）全部重定向。
  // 官方路由表：public/ui/assets/control-ui-connection-*.js 的 path 清单（2026.11.5 已核对）。
  var ALLOWED_ROUTES = ["/", "/chat", "/new", "/sessions", "/automations", "/cron"];

  // 页面内容裁剪（v5, 2026-11-26）：zh 为主、en 兜底，全部对照部署 locale 验证
  var PROFILE_PATH = "/settings/profile";
  var APPEARANCE_PATH = "/settings/appearance";

  // 个人资料页要隐藏的设置行（按 .settings-row__title 文案匹配）：
  // 使用统计(跳 /usage) + 身份区 GitHub 相关三行；头像/显示名称/关联邮箱/个人指令 保留
  var HIDE_PROFILE_ROW_TITLES = new Set([
    "使用统计", "Usage statistics",
    "GitHub 账号", "GitHub account",
    "Git 共同作者署名", "Git co-author credit",
    "在拉取请求中添加 OpenClaw 署名", "Add OpenClaw attribution to pull requests"
  ]);

  // 外观页要整节隐藏的 section（按 h2.settings-section__heading 文案匹配）
  var HIDE_APPEARANCE_SECTIONS = new Set([
    "浏览器标签页图标", "Browser tab icon",
    "龙虾图鉴", "Lobsterdex",
    "会话来源", "Session sources",
    "连接", "Connection",
    "从 tweakcn 导入", "Import from tweakcn",
    "会话存储", "Session storage"
  ]);

  // 外观页要隐藏的 h3 子节（section 内嵌子节，按 h3.settings-section__heading 文案匹配）。
  // 会话观察器 = 侧边栏 section 末尾的子节（v7 修复，zh/en locale 已验证）。
  var HIDE_APPEARANCE_SUBSECTIONS = new Set([
    "会话观察器", "Session observer"
  ]);

  // 外观页要单独隐藏的设置行（聊天节内的外部打开链接开关）
  var HIDE_APPEARANCE_ROW_TITLES = new Set([
    "在 OpenClaw 外部打开链接", "Open links outside OpenClaw"
  ]);

  function normPath(hrefOrPath) {
    var p;
    try {
      p = new URL(hrefOrPath, location.origin).pathname;
    } catch (err) {
      p = hrefOrPath;
    }
    p = p.replace(/\/$/, "") || "/";
    if (BASE && p.indexOf(BASE) === 0) p = p.slice(BASE.length) || "/";
    return p;
  }

  function applySettingsTrim() {
    var items = document.querySelectorAll(".settings-sidebar__item");
    var touched = false;
    for (var i = 0; i < items.length; i++) {
      var el = items[i];
      if (el.getAttribute("data-portal-features")) continue;
      var href = el.getAttribute("href") || "";
      if (!href) continue; // 非路由项（如无 href 的占位）不动
      var p = normPath(href);
      // v6 白名单：不管 /settings/* 还是顶级路由(/debug /logs /custodian …)，
      // 不在 KEEP 集合里的设置侧栏项一律隐藏
      if (!KEEP_SETTINGS_PATHS.has(p)) {
        el.setAttribute("data-portal-features", "hidden");
        el.style.display = "none";
        touched = true;
      }
    }
    if (!touched) return;
    // 分组被清空后隐藏整个分组（含组标签），避免留下空标题
    var groups = document.querySelectorAll(".settings-sidebar__group");
    for (var g = 0; g < groups.length; g++) {
      var grp = groups[g];
      var kids = grp.querySelectorAll(".settings-sidebar__item,.settings-sidebar__subitem");
      if (!kids.length) continue;
      var anyVisible = false;
      for (var k = 0; k < kids.length; k++) {
        if (!kids[k].hasAttribute("data-portal-features") && kids[k].style.display !== "none") {
          anyVisible = true;
          break;
        }
      }
      if (!anyVisible) {
        grp.setAttribute("data-portal-features", "group-hidden");
        grp.style.display = "none";
      }
    }
  }

  // 前缀匹配：本路径或其全部子路径（如 /activity/<personId>、/dashboards/<id>、/chat/<sessionKey>）
  function underPrefix(p, b) {
    return p === b || p.indexOf(b + "/") === 0;
  }

  // v14：路由是否属于员工端保留页面（设置侧栏白名单 + 顶级保留路由）
  function routeAllowed(p) {
    if (KEEP_SETTINGS_PATHS.has(p)) return true;
    for (var i = 0; i < ALLOWED_ROUTES.length; i++) {
      if (underPrefix(p, ALLOWED_ROUTES[i])) return true;
    }
    return false;
  }

  // 深链守卫：不在白名单 → 设置类回 /settings/appearance，其余回聊天页（v14 白名单）
  function guardSettingsRoute() {
    var p = normPath(location.pathname);
    if (routeAllowed(p)) return;
    var target = p.indexOf("/settings") === 0 ? BASE + "/settings/appearance" : BASE + "/chat";
    window.history.replaceState({}, "", target);
    window.dispatchEvent(new PopStateEvent("popstate", { state: {} }));
  }

  // ---- v17(2026-12-07)：pushState/replaceState 补丁 —— 堵隐藏页的应用内导航口子 ----
  // nginx 302 只拦整页加载；官方应用内导航走 history.pushState/replaceState（无 HTTP
  // 请求、不触发 popstate），v14 守卫拦不到。本脚本 defer 注入 <head>，先于 app 的
  // module 脚本执行，顶层 patch 后所有 in-app 导航（菜单/命令面板/侧栏/官方新功能）
  // 都会经过这里；目标不在白名单即改写为兜底页，state 原样透传。
  function patchHistoryNavigation() {
    if (window.__pfHistoryPatched) return;
    window.__pfHistoryPatched = true;
    function wrap(method) {
      var original = window.history[method];
      if (typeof original !== "function") return;
      window.history[method] = function (state, unused, url) {
        try {
          if (url != null && String(url).length > 0) {
            var p = normPath(String(url));
            if (!routeAllowed(p)) {
              url = p.indexOf("/settings") === 0 ? BASE + "/settings/appearance" : BASE + "/chat";
            }
          }
        } catch (err) {
          /* 解析失败 → 原样交给原始函数 */
        }
        return original.call(this, state, unused, url);
      };
    }
    wrap("pushState");
    wrap("replaceState");
  }
  patchHistoryNavigation();

  // ---- v17(2026-12-07)：+ 菜单 技能/插件「管理」→「引用」（千问式）----
  // 隐藏三个管理入口（页脚 管理 Skills / 管理插件 / 添加 MCP 服务器）+ 其前方分隔线。
  // 分隔线是 kind:content 项（无 data-value 属性），按"管理项的前一个兄弟节点"定位。
  var PLUS_MANAGE_VALUES = Object.create(null);
  PLUS_MANAGE_VALUES["manage-skills"] = 1;
  PLUS_MANAGE_VALUES["manage-plugins"] = 1;
  PLUS_MANAGE_VALUES["add-server"] = 1;

  function applyPlusMenuTransform() {
    var items = document.querySelectorAll('.agent-chat__capability-menu-panel [data-value]');
    for (var i = 0; i < items.length; i++) {
      var el = items[i];
      var dv = el.getAttribute("data-value");
      if (!PLUS_MANAGE_VALUES[dv] || el.getAttribute("data-portal-features")) continue;
      hideEl(el, "plus-manage:" + dv);
      var prev = el.previousElementSibling;
      if (prev && !prev.hasAttribute("data-value")) hideEl(prev, "plus-manage-divider");
    }
  }

  // 向 composer 输入框插入引用文本（在光标处），并通知框架刷新状态
  function insertComposerReference(text) {
    var ta = document.querySelector(".agent-chat__composer-combobox textarea") || document.querySelector("textarea");
    if (!ta) return;
    var v = ta.value || "";
    var start = typeof ta.selectionStart === "number" ? ta.selectionStart : v.length;
    var end = typeof ta.selectionEnd === "number" ? ta.selectionEnd : v.length;
    ta.value = v.slice(0, start) + text + v.slice(end);
    var pos = start + text.length;
    try { ta.focus(); ta.setSelectionRange(pos, pos); } catch (err) { /* contenteditable 等不支持 setSelectionRange */ }
    try {
      ta.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: true, inputType: "insertText", data: text }));
    } catch (err) {
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }

  // 关闭 + 菜单：优先点触发按钮（toggle 收起），兜底对面板发 Escape
  function closePlusMenu() {
    var trigger = document.querySelector('[aria-controls^="chat-composer-plus-"]');
    if (trigger && typeof trigger.click === "function") { trigger.click(); return; }
    var panel = document.querySelector(".agent-chat__capability-menu-panel");
    if (panel) panel.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  }

  // ---- v5(2026-11-26): 页面内容裁剪（个人资料 / 外观）----

  function normText(s) {
    return (s || "").replace(/\s+/g, " ").trim();
  }

  function hideEl(el, why) {
    if (!el || el.getAttribute("data-portal-features")) return;
    el.setAttribute("data-portal-features", "hidden:" + why);
    el.style.display = "none";
  }

  // 按行标题文案隐藏设置行（行根 = 最近的 .settings-row；标题在 .settings-row__title，
  // 普通行是 span、堆叠行是 summary，closest 均可命中）
  function hideRowsByTitle(root, titles, why) {
    var titleEls = root.querySelectorAll(".settings-row__title");
    for (var i = 0; i < titleEls.length; i++) {
      var label = normText(titleEls[i].textContent);
      if (!label || !titles.has(label)) continue;
      var row = titleEls[i].closest ? titleEls[i].closest(".settings-row") : null;
      hideEl(row, why);
    }
  }

  // 按 section 标题(h2)文案整节隐藏；无 h2 时兜底匹配 h3（个别虚拟 section 用子节样式头部）
  function hideSectionsByTitle(root, titles, why) {
    var sections = root.querySelectorAll("section.settings-section");
    for (var i = 0; i < sections.length; i++) {
      if (sections[i].hasAttribute("data-portal-features")) continue;
      var h2 = sections[i].querySelector("h2.settings-section__heading");
      var label = h2 ? normText(h2.textContent) : "";
      if (!label) {
        var h3 = sections[i].querySelector("h3.settings-section__heading");
        label = h3 ? normText(h3.textContent) : "";
      }
      if (label && titles.has(label)) hideEl(sections[i], why);
    }
  }

  // 按子节标题(h3)文案隐藏：隐藏 h3 头部包裹 div + 其后所有兄弟元素，
  // 直到下一个 .settings-section__header（下一个子节/section 头）或父级末尾。
  // 用于 section 内嵌子节（会话观察器在 侧边栏 section 末尾）。
  function hideSubsectionsByTitle(root, titles, why) {
    var headings = root.querySelectorAll("h3.settings-section__heading");
    for (var i = 0; i < headings.length; i++) {
      var label = normText(headings[i].textContent);
      if (!label || !titles.has(label)) continue;
      var header = headings[i].closest(".settings-section__header") || headings[i].parentElement;
      var el = header;
      while (el) {
        // 撞到下一个头部（其他子节/section）就停，不动它
        if (el !== header && el.classList && el.classList.contains("settings-section__header")) break;
        hideEl(el, why);
        el = el.nextElementSibling;
      }
    }
  }

  function applyProfileTrim() {
    if (normPath(location.pathname) !== PROFILE_PATH) return;
    // 访问权限区块 / 已关联账户 / GitHub 连接（自定义元素，整块隐藏）
    hideEl(document.getElementById("settings-profile-access"), "profile-access");
    var customs = document.querySelectorAll("openclaw-model-accounts, openclaw-github-connections");
    for (var i = 0; i < customs.length; i++) hideEl(customs[i], "profile-custom");
    // 使用统计行 + 身份区 GitHub 三行
    hideRowsByTitle(document.body, HIDE_PROFILE_ROW_TITLES, "profile-row");
  }

  function applyAppearanceTrim() {
    if (normPath(location.pathname) !== APPEARANCE_PATH) return;
    hideSectionsByTitle(document.body, HIDE_APPEARANCE_SECTIONS, "appearance-section");
    // v7: h3 子节（会话观察器，嵌在 侧边栏 section 内）
    hideSubsectionsByTitle(document.body, HIDE_APPEARANCE_SUBSECTIONS, "appearance-subsection");
    // 浏览器标签页图标 section 的类名兜底（防 locale 差异）
    hideEl(document.querySelector("section.settings-tab-icon"), "appearance-tabicon");
    hideRowsByTitle(document.body, HIDE_APPEARANCE_ROW_TITLES, "appearance-row");
  }

  // v14(2026-12-02)：聊天模型选择器裁剪（账号区 / 管理模型入口）——
  // CSS（含 :has()）已覆盖，这里做 DOM 兜底（不支持 :has 的旧浏览器、以及重新打开面板时的新节点）。
  // 账号区根 = section.chat-controls__provider-model-group（内含 .chat-controls__account-heading）；
  // 管理模型 = [data-chat-model-setup]（空目录文案 chat.modelControls.emptyModelsAction）
  //            + provider 行齿轮 [data-chat-model-provider-settings] + .chat-controls__model-catalog-action。
  function applyModelPickerTrim() {
    var headings = document.querySelectorAll(".chat-controls__account-heading");
    for (var i = 0; i < headings.length; i++) {
      var sec = headings[i].closest ? headings[i].closest(".chat-controls__provider-model-group") : null;
      hideEl(sec || headings[i], "model-account");
    }
    var setupEls = document.querySelectorAll(
      "[data-chat-model-setup],[data-chat-model-provider-settings],.chat-controls__model-catalog-action"
    );
    for (var j = 0; j < setupEls.length; j++) hideEl(setupEls[j], "model-setup");
  }

  // ---- v10(2026-11-26): 头像"身份和应用菜单"(.sidebar-identity-menu) 裁剪 + 退出登录注入 ----
  // v9 失败原因：用 .session-menu__* 类名（部署 bundle 中不存在）→ gate 永不命中。
  // v10 按 rA 菜单渲染器真实 DOM 重写（部署 bundle 2026.11.5 已验证）：
  //   面板   div.oc-menu.sidebar-identity-menu（打开时挂载，popover，body 下 MutationObserver 可感知）
  //   菜单项 button.oc-menu-item[data-value="command:xxx"]（data-value=项 id，语言无关、稳定）
  //   项内   .oc-menu-item__icon（包裹）+ span.sidebar-customize-menu__text（文案）+ 可选 .oc-menu-item__details
  //   分隔线 div.sidebar-customize-menu__separator
  //   页脚   group 容器 .sidebar-identity-menu__footer（关于/主题，保留）
  // 隐藏项 id（sidebar-menus-render 构建代码已验证，zh/en 文案对照）：
  //   command:updates(更新) command:usage(用量) command:pair-mobile(配对设备)
  //   command:apps(获取应用) command:debug-overlay(系统繁忙程度) command:help(帮助,子菜单=社区链接)
  // 保留：command:profile(身份头) command:settings(设置) command:gateways(网关,如有)
  //       command:retry-connect(重试连接,仅断连出现) 页脚 关于/主题
  // 菜单为打开时新建 DOM，每次 schedule tick（MutationObserver）重跑即可；隐藏用 inline style。
  var HIDE_IDENTITY_VALUES = new Set([
    "command:updates",
    "command:usage",
    "command:pair-mobile",
    "command:apps",
    "command:debug-overlay",
    "command:help"
  ]);

  function hideIdentityMenuItems(menu) {
    var items = menu.querySelectorAll("button.oc-menu-item[data-value]");
    for (var i = 0; i < items.length; i++) {
      var btn = items[i];
      var val = btn.getAttribute("data-value") || "";
      if (!HIDE_IDENTITY_VALUES.has(val)) continue;
      // 跳过页脚（关于/主题 保留）；页脚是独立 group 容器 .sidebar-identity-menu__footer（双保险）
      if (btn.closest && btn.closest(".sidebar-identity-menu__footer")) continue;
      hideEl(btn, "identity-menu");
    }
    // 清理孤立分隔线：两侧都为被隐藏项/相邻分隔线时才隐藏（保留 页脚前/身份头后 的分隔线）
    var seps = menu.querySelectorAll(".sidebar-customize-menu__separator");
    for (var s = 0; s < seps.length; s++) {
      var sep = seps[s];
      if (sep.getAttribute("data-portal-features")) continue;
      var prev = sep.previousElementSibling, next = sep.nextElementSibling;
      function gone(n) { return n && (n.style.display === "none" || n.getAttribute("data-portal-features")); }
      function isSep(n) { return n && n.classList && n.classList.contains("sidebar-customize-menu__separator"); }
      if ((gone(prev) && gone(next)) || (isSep(prev) && gone(next)) || (gone(prev) && isSep(next)) || (isSep(prev) && isSep(next))) {
        hideEl(sep, "identity-sep");
      }
    }
  }

  // 退出登录注入：克隆 设置 项（data-value="command:settings"，标准 button，结构 icon+文案 齐全），
  // 换成 退出 图标 + "退出登录" 文案，插到主列表末尾（页脚 group 之前）。
  function injectLogoutItem(menu) {
    if (menu.querySelector("[data-portal-logout-item]")) return;
    var donor = menu.querySelector('button.oc-menu-item[data-value="command:settings"]');
    if (!donor) return; // 设置项不存在则不注入（避免克隆错结构）
    var clone = donor.cloneNode(true);
    clone.removeAttribute("data-portal-features");
    clone.removeAttribute("aria-pressed");
    clone.removeAttribute("aria-expanded");
    clone.removeAttribute("disabled");
    clone.style.cssText = "";
    clone.setAttribute("data-portal-logout-item", "true");
    clone.setAttribute("data-value", "portal:logout");
    clone.setAttribute("type", "button");
    clone.setAttribute("aria-label", "退出登录");
    var txt = clone.querySelector(".sidebar-customize-menu__text");
    if (txt) txt.textContent = "退出登录";
    var icon = clone.querySelector(".oc-menu-item__icon");
    if (icon) {
      icon.innerHTML =
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
        '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"></path>' +
        '<path d="M16 17l5-5-5-5"></path>' +
        '<path d="M21 12H9"></path></svg>';
    }
    var details = clone.querySelector(".oc-menu-item__details");
    if (details) details.remove();
    clone.title = "退出 AgentVerseOS 账号（当前 AI 数据保留）";
    clone.addEventListener("click", function () {
      if (!window.confirm("确定退出登录吗？")) return;
      clone.disabled = true;
      var t2 = clone.querySelector(".sidebar-customize-menu__text");
      if (t2) t2.textContent = "退出中…";
      fetch("/api/auth/logout", { method: "POST" }).catch(function () {}).finally(function () {
        location.replace("/login");
      });
    });
    // 插入位置：主列表末尾（页脚 group .sidebar-identity-menu__footer 之前；找不到就 append 到 menu）
    var footer = menu.querySelector(".sidebar-identity-menu__footer");
    var insertBefore = footer ? footer : null;
    var parent = footer ? footer.parentElement : menu;
    if (parent.contains(clone) === false) parent.insertBefore(clone, insertBefore);
  }

  function applyIdentityMenuTrim() {
    var menus = document.querySelectorAll(".sidebar-identity-menu");
    for (var i = 0; i < menus.length; i++) {
      if (!menus[i].querySelector("button.oc-menu-item[data-value]")) continue; // 菜单尚未展开
      hideIdentityMenuItems(menus[i]);
      injectLogoutItem(menus[i]);
    }
  }

  // ---- v6(2026-11-26): dock 隐藏 "询问 OpenClaw"(custodian) ----

  // custodian tab 文案前缀（ap()：OpenClaw 品牌 = 询问 OpenClaw/Ask OpenClaw；
  // 其他品牌 = 询问 {brand}/Ask {brand}）。home tab 文案 主页/Home，不撞前缀。
  var CUSTODIAN_LABEL_PREFIXES = ["询问", "Ask "];

  function isCustodianLabel(label) {
    for (var i = 0; i < CUSTODIAN_LABEL_PREFIXES.length; i++) {
      if (label.indexOf(CUSTODIAN_LABEL_PREFIXES[i]) === 0) return true;
    }
    return false;
  }

  function applyDockTrim() {
    var tabs = document.querySelectorAll(".assistant-panel-tab");
    if (!tabs.length) return;
    var homeTab = null;
    for (var i = 0; i < tabs.length; i++) {
      var tab = tabs[i];
      var label = normText(tab.textContent);
      if (!label) continue;
      if (tab.classList.contains("rail-header__title")) continue; // 头部标题按钮单独处理
      if (isCustodianLabel(label)) {
        hideEl(tab, "dock-custodian");
      } else {
        homeTab = tab;
      }
    }
    // 若当前目的地已是 custodian（头部标题也是询问前缀），通过官方 handler 切回 home
    var titleBtn = document.querySelector(".assistant-panel-tab.rail-header__title");
    if (titleBtn && homeTab && isCustodianLabel(normText(titleBtn.textContent))) {
      homeTab.click();
    }
  }

  // rail 注入按钮（与"会话"同款 .sidebar-rail__button）
  // v12(2026-11-27)：插件入口移除（插件/技能统一由管理端维护）
  var RAIL_ENTRIES = [
    { path: "/automations", label: "自动化", icon: "automations" }
  ];

  // 官方图标（icon-data，stroke 图标，viewBox 0 0 24 24，currentColor）
  var ICONS = {
    customize:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<rect width="7" height="7" x="3" y="3" rx="1.5"></rect>' +
      '<rect width="7" height="7" x="14" y="3" rx="1.5"></rect>' +
      '<rect width="7" height="7" x="3" y="14" rx="1.5"></rect>' +
      '<path d="M17.5 14.5v6M14.5 17.5h6"></path></svg>',
    automations:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<circle cx="12" cy="12" r="10"></circle>' +
      '<path d="M12 6v6l4 2"></path></svg>'
  };

  function injectCss() {
    if (document.getElementById("portal-features-css")) return;
    var st = document.createElement("style");
    st.id = "portal-features-css";
    st.textContent = HIDE_CSS + "\n" + STATIC_CSS;
    (document.head || document.documentElement).appendChild(st);
  }

  function applyNavFilters() {
    var items = document.querySelectorAll(".nav-item");
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      if (item.getAttribute("data-portal-features")) continue;
      var textEl = item.querySelector(".nav-item__text");
      var label = ((textEl ? textEl.textContent : item.textContent) || "").trim();
      if (HIDE_NAV_TEXT.has(label)) {
        item.setAttribute("data-portal-features", "hidden");
        item.style.display = "none";
      }
    }
  }

  // 客户端路由：官方 app 内部同款模式（pushState + popstate → app router 重解析 location）
  function clientNavigate(path) {
    var url = BASE + path;
    try {
      window.history.pushState({}, "", url);
      window.dispatchEvent(new PopStateEvent("popstate", { state: {} }));
    } catch (err) {
      window.location.assign(url); // 兜底：整页跳转（nginx /ui/* 深路由回退 index.html）
    }
  }

  // 注入按钮 active 态：官方 rail 按钮的激活样式是 [aria-pressed=true]/[aria-current=page]
  function syncActive() {
    var p = location.pathname.replace(/\/$/, "") || "/";
    var active = null;
    if (p === BASE + "/automations" || p === BASE + "/cron" || p.indexOf(BASE + "/automations/") === 0 || p.indexOf(BASE + "/cron/") === 0) active = "/automations";
    var btns = document.querySelectorAll("[data-portal-rail-btn]");
    for (var i = 0; i < btns.length; i++) {
      if (btns[i].getAttribute("data-portal-rail-btn") === active) {
        btns[i].setAttribute("aria-pressed", "true");
      } else {
        btns[i].removeAttribute("aria-pressed");
      }
    }
  }

  function injectedCount() {
    return document.querySelectorAll("[data-portal-rail-btn]").length;
  }

  function injectRailButtons() {
    var views = document.querySelector("nav.sidebar-rail .sidebar-rail__views");
    if (!views || injectedCount() >= RAIL_ENTRIES.length) return;
    for (var i = 0; i < RAIL_ENTRIES.length; i++) {
      var def = RAIL_ENTRIES[i];
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "sidebar-rail__button";
      btn.setAttribute("data-portal-rail-btn", def.path);
      btn.setAttribute("aria-label", def.label);
      btn.title = def.label;
      btn.innerHTML = ICONS[def.icon];
      btn.addEventListener("click", (function (p) {
        return function () {
          clientNavigate(p);
          syncActive();
        };
      })(def.path));
      views.appendChild(btn);
    }
  }

  var scheduled = false;
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(function () {
      scheduled = false;
      applyNavFilters();
      injectRailButtons();
      applySettingsTrim();
      applyProfileTrim();
      applyAppearanceTrim();
      applyModelPickerTrim();
      applyDockTrim();
      applyIdentityMenuTrim();
      applyPlusMenuTransform();
    });
  }

  function start() {
    injectCss();
    applyNavFilters();
    injectRailButtons();
    applySettingsTrim();
    applyProfileTrim();
    applyAppearanceTrim();
    applyModelPickerTrim();
    applyDockTrim();
    applyIdentityMenuTrim();
    guardSettingsRoute();
    syncActive();
    window.addEventListener("popstate", function () {
      syncActive();
      guardSettingsRoute();
    });
    // v17：+ 菜单 技能/插件 项点击 → 「引用」进输入框（capture 先于 app 处理器，
    // 挡掉官方 会话级开关 行为；详见 applyPlusMenuTransform 注释）
    document.addEventListener("click", function (e) {
      var t = e.target;
      if (!t || typeof t.closest !== "function") return;
      var item = t.closest('[data-value^="skill:"], [data-value^="server:"], [data-value^="tool:"]');
      if (!item) return;
      if (!item.closest(".agent-chat__capability-menu-panel")) return;
      e.preventDefault();
      e.stopPropagation();
      var dv = item.getAttribute("data-value") || "";
      var labelEl = item.querySelector(".oc-menu-item__label");
      var name = labelEl ? String(labelEl.textContent || "").trim() : "";
      if (!name) name = dv.slice(dv.indexOf(":") + 1);
      if (!name) return;
      var prefix = dv.indexOf("skill:") === 0 ? "使用技能：" : "使用插件：";
      insertComposerReference(prefix + name + " ");
      closePlusMenu();
    }, true);
    if (document.body) {
      // rail 卸载/重挂（侧栏展开/收起切换）后 DOM 重建，自动补回注入按钮
      new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();


/* ===== v11 (2026-11-26) / v12 (2026-11-27)：会话菜单裁剪 / 删除项提级 / 创建者信息去除 /
 *      右侧面板保持隐藏（强制关闭 v11 残留展开态）/ 左侧栏 Qwen 式展开+按钮全名+顶部 logo =====
 * v15 (2026-12-02 用户反馈“点删除没反应、F12 无请求”)：删除链路补上状态同步与可见反馈。
 *   官方链路：菜单项 onClick → controller runAction('delete') → actionDisabled('delete')
 *   = !deleteAllowed 时静默 return → 才会弹应用内确认框 → 确认后发 sessions.delete RPC。
 *   v11.1 注入项是克隆「高级」触发器，不反映 deleteAllowed，所以被 disable 时（主会话/
 *   hasActiveRun/归档中等）完全没反馈。现在：①注入项按官方项状态置灰 + title 原因；
 *   ②禁用时点击 toast 说明原因；③可用时点击后校验确认框是否真的弹出，未弹出时
 *   用活节点重试一次并最终 toast 提示（不再静默）。
 * 独立 IIFE（运行时行为）。第一个 IIFE 负责 CSS 注入（含 v12 左侧栏展开样式）
 * 与 设置/rail/路由 裁剪，本节不重复其职责。
 * 全部 DOM 钩子对照部署 bundle 2026.11.5 静态验证（细节见文件头 v11/v12 注释 +
 * workspace memory/2026-11-26.md、memory/2026-11-27.md）。
 */
(function () {
  "use strict";

  var BASE = (document.documentElement.getAttribute("data-openclaw-control-ui-base-path") || "/ui").replace(/\/+$/, "");

  function hideEl(el, why) {
    if (!el || el.getAttribute("data-portal-features")) return;
    el.setAttribute("data-portal-features", "hidden:" + why);
    el.style.display = "none";
  }

  // 部署 bundle 结构（2026.11.5 实测 + rA 渲染器源码 2026-11-27 复核）：
  //   根面板 = div.oc-overlay.oc-menu.session-menu__panel[popover][role=menu]
  //   "高级"行 = 嵌套 rA 的 trigger 按钮（data-value="submenu:advanced"，普通 onClick，
  //              合成 click 可驱动）；子菜单 surface（div.oc-overlay.oc-menu[popover]）是根面板的
  //              DOM 后代（嵌套 rA 根 div 内、trigger 同层）。
  //   ⚠ 子菜单内容（fork/复制详情/消息传递块/delete…）在根菜单打开时【立即渲染】
  //     （嵌套 rA 继承根 lazy=false，并非"lazy 首开才建"）→ 任何
  //     panel.querySelector('[data-value="delete"]') 都会命中嵌套官方 delete。
  //     这是 v11 删除项消失 bug 的根因：hasFork&&del 恒真 → 官方 delete 被隐藏，
  //     同时 !del 永不成立/注入守卫被挡 → 顶层删除从未注入。v11.1 改根层作用域判定。
  // 根层作用域：最近的 .oc-overlay 祖先就是 panel 本身的元素才算根层；
  // 嵌套子菜单 surface 内的元素属于嵌套层。
  function rootLevelItem(panel, sel) {
    var els = panel.querySelectorAll(sel);
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      var ov = el.closest ? el.closest(".oc-overlay") : null;
      if (ov === panel) return el;
    }
    return null;
  }

  // 「高级」子菜单内的官方 delete（嵌套层）。单选态恒在 DOM（嵌套 popover closed 态）；
  // 多选态无 advanced 入口 → 自然为 null。
  function nestedOfficialDelete(panel) {
    var els = panel.querySelectorAll('[data-value="delete"]');
    for (var i = 0; i < els.length; i++) {
      var ov = els[i].closest ? els[i].closest(".oc-overlay") : null;
      if (ov && ov !== panel) return els[i];
    }
    return null;
  }

  // v16(2026-12-02 用户实测原版「高级 → 删除」可正常弹确认框并删除成功)：
  // v15 的「克隆顶层项 + 脚本代点官方项」不可靠 —— cloneNode 不复制 Solid 挂的处理器，
  // 只能由 JS 再去 click 官方节点；点击那一刻菜单/子菜单往往已被重建，click 落在
  // 已脱离文档的节点上 → 无确认框、无 sessions.delete 请求（即「删除操作未能触发」）。
  // 改为直接【移动官方 delete 节点】到根层「高级」之后：节点与其原生处理器都保留，
  // 用户点击即走官方链路（runAction → actionDisabled → 确认框 → sessions.delete），
  // 不再由脚本代点。官方子菜单内容在根菜单打开时就已渲染且是根面板的 DOM 后代，
  // 因此无需先展开「高级」。
  function promoteOfficialDelete(panel) {
    var adv = rootLevelItem(panel, '[data-value="submenu:advanced"]');
    if (!adv) return; // compact 态 / 多选态：根层无「高级」入口
    var del = nestedOfficialDelete(panel);
    if (!del) {
      var done = rootLevelItem(panel, "[data-portal-delete-item]");
      if (done) syncPromotedDeleteState(done); // 已提升，幂等返回
      return;
    }
    // 官方重建过列表 → 根层旧节点的闭包指向旧会话，必须丢弃后用新节点
    var stale = rootLevelItem(panel, "[data-portal-delete-item]");
    if (stale) stale.remove();
    del.setAttribute("data-portal-delete-item", "1");
    // 兼容 v15 的隐藏标记（当时是「子菜单项隐藏」，移动后必须可见）
    if (del.getAttribute("data-portal-features")) {
      del.removeAttribute("data-portal-features");
      del.style.display = "";
    }
    if (del.previousElementSibling !== adv) adv.insertAdjacentElement("afterend", del);
    if (!del.getAttribute("data-portal-diag-moved")) {
      del.setAttribute("data-portal-diag-moved", "1");
      portalDiag("v16|move|state=" + (panel.getAttribute("data-state") || "-") +
        "|root=" + (del.closest(".oc-overlay") === panel ? 1 : 0));
    }
    bindPromotedDeleteHint(del);
    syncPromotedDeleteState(del);
  }

  // 官方把禁用态渲染成 data-disabled（menu-runtime 实测）→ 置灰 + 悬停说明；
  // 但【不能】写 aria-disabled/disabled：官方菜单样式会据此改 pointer-events，项就点不动了。
  function syncPromotedDeleteState(del) {
    var off = del.getAttribute("data-disabled") === "true" ||
      del.getAttribute("aria-disabled") === "true";
    if (off) {
      del.setAttribute("title", "该会话当前不可删除（主会话或仍在运行中）");
      del.style.opacity = "0.5";
    } else {
      del.setAttribute("title", "删除该会话及其对话记录");
      del.style.opacity = "";
    }
  }

  // 不可删时官方 runAction 静默 return（无框无请求）→ 补一条可见提示；
  // 不拦截事件，官方处理器照常执行。
  function bindPromotedDeleteHint(del) {
    if (del.getAttribute("data-portal-delete-hint")) return;
    del.setAttribute("data-portal-delete-hint", "1");
    del.addEventListener("click", function () {
      // 二次点击（本函数自己代点的）→ 直接交给官方委托处理器，避免递归
      if (del.getAttribute("data-portal-firing")) return;
      var disabled = del.getAttribute("data-disabled");
      portalDiag("v17|click|disabled=" + (disabled || "-") +
        "|conn=" + (del.isConnected ? 1 : 0) +
        "|root=" + (del.closest(".oc-overlay") && del.closest(".oc-overlay").getAttribute("data-state") || "-"));
      if (disabled === "true" || del.getAttribute("aria-disabled") === "true") {
        portalToast("该会话当前不可删除（主会话或仍在运行中）");
        return;
      }
      // 官方删除项绑定的是「高级」子菜单那套菜单 machine：子菜单未展开时 machine 停着，
      // 点击只会 send 到停了的状态 → 不弹确认框（2026-12-02 多轮日志实证：v16 移动节点、
      // v16 keydown 都无效）。官方原版路径有效 → 先程序化打开「高级」子菜单把 machine
      // 唤醒，再重新点官方删除项（此时 send 才会被处理）。
      var panel = del.closest(".oc-overlay");
      var adv = panel && rootLevelItem(panel, '[data-value="submenu:advanced"]');
      if (!adv) {
        portalDiag("v17|no-adv");
        portalToast("未找到「高级」菜单，请刷新页面（Ctrl+F5）后重试");
        return;
      }
      del.setAttribute("data-portal-firing", "1");
      window.setTimeout(function () { del.removeAttribute("data-portal-firing"); }, 1500);
      var before = dialogCount();
      try { adv.click(); } catch (err) {}
      window.setTimeout(function () {
        if (dialogCount() > before) { portalDiag("v17|dlg-adv"); return; }
        try { del.click(); } catch (err) {}
        window.setTimeout(function () {
          portalDiag("v17|retry|dlg=" + (dialogCount() > before ? 1 : 0) +
            "|conn=" + (del.isConnected ? 1 : 0) +
            "|panel=" + (panel && panel.isConnected ? (panel.getAttribute("data-state") || "?") : "gone"));
        }, 600);
      }, 260);
    });
  }

  // 临时诊断（v16 验证期，确认后删除）：直接打统一入口 nginx access log，不走后端接口。
  function portalDiag(tag) {
    try { fetch("/api/__portal_diag?d=" + encodeURIComponent(tag), { keepalive: true }).catch(function () {}); } catch (err) {}
  }

  function dialogCount() {
    try {
      return document.querySelectorAll("openclaw-modal-dialog,.openclaw-modal-dialog,.oc-modal-dialog,[role=dialog]").length;
    } catch (err) { return 0; }
  }

  // 轻量 toast：删除链路的任何失败都必须让用户看得见（v15 之前是完全静默）。
  var toastTimer = 0;
  function portalToast(msg) {
    var el = document.getElementById("portal-toast");
    if (!el) {
      el = document.createElement("div");
      el.id = "portal-toast";
      el.setAttribute("role", "status");
      el.style.cssText = "position:fixed;left:50%;bottom:36px;transform:translateX(-50%);z-index:2147483647;" +
        "max-width:min(560px,calc(100vw - 48px));padding:10px 16px;border-radius:10px;" +
        "background:rgba(24,24,27,.94);color:#fff;font:14px/1.55 system-ui,-apple-system,'Segoe UI',sans-serif;" +
        "box-shadow:0 8px 24px rgba(0,0,0,.28);opacity:0;transition:opacity .16s ease;pointer-events:none";
      (document.body || document.documentElement).appendChild(el);
    }
    el.textContent = msg;
    el.style.opacity = "1";
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(function () { el.style.opacity = "0"; }, 4500);
  }

  function cleanSessionSeparators(panel) {
    var seps = panel.querySelectorAll(".session-menu__separator");
    for (var s = 0; s < seps.length; s++) {
      var sep = seps[s];
      if (sep.getAttribute("data-portal-features")) continue;
      var prev = sep.previousElementSibling, next = sep.nextElementSibling;
      function gone(n) {
        if (!n) return false;
        if (n.style && n.style.display === "none") return true;
        if (n.getAttribute && n.getAttribute("data-portal-features")) return true;
        // v11.1：HIDE_CSS（display:none !important）隐藏的项无内联样式，用 computed style 判定
        try { if (window.getComputedStyle(n).display === "none") return true; } catch (err) {}
        return false;
      }
      if (gone(prev) || gone(next)) hideEl(sep, "session-sep");
    }
  }

  function applySessionMenuTrim() {
    // v11.1：同时覆盖侧栏会话菜单与聊天头 ⋯ 菜单（两者用同一套 view factory，
    // 根层项相同：advanced trigger + 嵌套子菜单；聊天头为 lazy 渲染，打开时
    // observer 自动补 trim。多选态/compact 态无 submenu:advanced trigger → 提升自动跳过）
    var panels = document.querySelectorAll(".session-menu__panel, .chat-header-session-menu__panel");
    for (var i = 0; i < panels.length; i++) {
      var panel = panels[i];
      var comm = panel.querySelector(".session-menu__communication");
      if (comm) hideEl(comm, "session-comm");
      // 官方 delete：从「高级」子菜单提升到根层（移动原节点，保留其原生处理器）
      promoteOfficialDelete(panel);
      cleanSessionSeparators(panel);
    }
  }

  // v12：官方右侧面板是裁剪隐藏项（v11 决策：toggle 被 HIDE_CSS 隐藏，浏览器端无其他入口）。
  // 但 v11 曾自动展开它一次，open=true 写进了 per-session 持久化 settings
  // （sidebarSessionLayouts）→ 重载后仍会展开。加载时强制关一次：程序化 click 官方
  // 隐藏 toggle 走官方 handler 关闭并回写 closed；之后用户无再开入口。
  var rightPanelClosed = false;
  var rightPanelTries = 0;
  function officialPanelToggle() {
    return (
      document.querySelector("button.chat-pane__panels-toggle") ||
      document.querySelector('button[aria-label="面板"]') ||
      document.querySelector('button[aria-label="Panels"]')
    );
  }

  function ensureRightPanelClosed() {
    if (rightPanelClosed || rightPanelTries >= 8) return;
    var region = document.querySelector(".sidebar-region");
    if (!region) return;
    if (region.classList.contains("sidebar-region--mobile-host")) { rightPanelClosed = true; return; }
    if (!region.classList.contains("sidebar-region--open")) { rightPanelClosed = true; return; }
    var btn = officialPanelToggle();
    if (!btn) return;
    rightPanelTries += 1;
    btn.click();
  }

  // ---- v13（2026-11-27 用户反馈重做）：左侧栏展开 + 会话列表开关 + 智能体 logo 品牌 + 展开显用户名 ----
  // 官方 rail（nav.sidebar-rail，52px 纯图标）原生无“展开看名称”能力（按钮文字被
  // .sidebar-rail .nav-item__text clip 隐藏，rail 按钮本身无文字节点）→ 本层自建：
  //   .shell 加 portal-rail-expanded 类 → grid 首列/rail 变宽 200px + 注入的
  //   span.portal-rail-label 显示（CSS 见 STATIC_CSS v12 段）。
  // 布局覆盖机制对照 2026.11.5 部署 bundle 验证（详见文件头 v12/v13 注释）：
  //   .shell grid = var(--shell-nav-width) minmax(0,1fr)；--shell-nav-expanded-width:258px；
  //   shell--nav-collapsed（官方列表收起态）时官方 CSS（非 JS 内联）把 --shell-nav-width
  //   写回 52px 且 .shell-nav 被 clip-path 裁到 52px → 本层关键覆盖上 !important
  //   （官方收起态 clip 规则展开后特异性 (0,4,0) 高于本层普通规则，且官方 CSS 由 JS
  //   动态注入，级联顺序不确定）。官方列表展开/收起不受影响，两层状态正交。
  var RAIL_EXPANDED_KEY = "portal.railExpanded";
  var railToggle = null; // 注入的切换钮（引用，供图标/文案同步）

  function railShell() {
    var nav = document.querySelector("nav.sidebar-rail");
    if (nav && nav.closest) return nav.closest(".shell");
    return document.querySelector(".shell--navigation-rail") || document.querySelector(".shell");
  }

  function railExpandedPref() {
    // 默认展开（用户定案：“正常默认页应该是展开”）；用户点收起后持久化 "0"
    try { return localStorage.getItem(RAIL_EXPANDED_KEY) !== "0"; } catch (err) { return true; }
  }

  function syncRailToggleContent(expanded) {
    if (!railToggle) return;
    // 幂等且轻量：仅在状态/内容不一致时重建 innerHTML（tick 每帧调用，不能每帧 churn）
    var span = railToggle.querySelector(".portal-rail-label");
    var want = expanded ? "收起" : "展开";
    if (span && span.textContent === want) return;
    railToggle.setAttribute("aria-label", expanded ? "收起左侧栏" : "展开左侧栏");
    railToggle.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      (expanded ? '<path d="M15 6l-6 6 6 6"/>' : '<path d="M9 6l6 6-6 6"/>') +
      '</svg>' +
      '<span class="portal-rail-label">' + (expanded ? "收起" : "展开") + "</span>";
  }

  function syncRailExpand() {
    // 幂等同步：官方只 toggle 自己的 class，portal-rail-expanded 不会被清；
    // 但 rail/模板重建或整页刷新后重新对齐状态（含 shell 引用失效场景）
    var shell = railShell();
    if (!shell) return;
    if (shell.classList.contains("shell--mobile-nav")) return; // 移动端布局不动
    var expanded = railExpandedPref();
    shell.classList.toggle("portal-rail-expanded", expanded);
    if (railToggle && document.body.contains(railToggle)) syncRailToggleContent(expanded);
  }

  // v13/v14: 顶部品牌（用户定案）：不注入独立 favicon 块（v12 的 portal-rail-brand 已删）——
  // 保留 rail 首位官方智能体卡（头像由管理端「智能体配置 → 身份 → 头像」写入
  // identity.avatar = /ui/agentverse-logo.svg，本层不碰头像节点），展开态由 CSS 放开
  // 官方隐藏的 .sidebar-agent-card__text 并整行化，本函数把名称槽重写为 "AgentVerseOS"。
  // 名称槽 = 官方 hover-marquee（nM 组件）：外层元素 class=sidebar-agent-card__name-text，
  // 内层 .hover-marquee__text 才是文字节点（bundle fR/hR 模板 + hover-marquee css 已验证）。
  // 幂等：值不同才写；官方改名重渲染时由 rAF tick 覆盖回（tick 每帧跑，总能赢）。
  function brandAgentCard() {
    var card = document.querySelector("nav.sidebar-rail .sidebar-agent-card");
    if (!card) return;
    var nameEl = card.querySelector(".sidebar-agent-card__name-text");
    if (!nameEl) return;
    var txt = nameEl.querySelector(".hover-marquee__text") || nameEl;
    if (txt.textContent !== "AgentVerseOS") txt.textContent = "AgentVerseOS";
  }

  // v13 的「会话列表」开关钮（injectRailListToggle 等）已按用户 2026-11-27 要求删除：
  // 与官方 rail「会话」视图按钮重复（页面上出现两个会话列表入口）；官方视图按钮点击
  // 自带 onToggleSidebar 展开逻辑，普通浏览器可用，保留官方入口。

  // 展开/收起切换钮：rail 末尾（头像 footer 之下）
  function injectRailToggle() {
    var rail = document.querySelector("nav.sidebar-rail");
    if (!rail) return;
    var existing = rail.querySelector(":scope > [data-portal-rail-toggle]");
    if (existing) {
      railToggle = existing;
      return;
    }
    var b = document.createElement("button");
    b.type = "button";
    b.className = "portal-rail-toggle";
    b.setAttribute("data-portal-rail-toggle", "true");
    b.addEventListener("click", function () {
      var shell = railShell();
      if (!shell) return;
      var next = !shell.classList.contains("portal-rail-expanded");
      try { localStorage.setItem(RAIL_EXPANDED_KEY, next ? "1" : "0"); } catch (err) {}
      shell.classList.toggle("portal-rail-expanded", next);
      syncRailToggleContent(next);
    });
    rail.appendChild(b);
    railToggle = b;
    syncRailToggleContent(railExpandedPref());
  }

  // rail 按钮名称提取：tooltip describe 属性 → button aria-label/title 兑底。
  // 官方 rail 按钮 DOM 无文字节点（名称只在 tooltip/aria-label）；
  // 视图按钮 aria-label 由官方 reactive 设置（会话/用户/页面，i18n）；
  // 新会话钮（a.sidebar-new-session，Ux 组件）aria-label=agentChip.newConversation。
  function portalBtnName(btn, tip) {
    var n = "";
    if (tip) {
      var d = tip.getAttribute("describe");
      if (d && d !== "true" && d !== "") n = d;
    }
    if (!n) n = btn.getAttribute("aria-label") || btn.getAttribute("title") || "";
    return String(n).replace(/\s+/g, " ").trim();
  }

  function labelRailButtons() {
    var rail = document.querySelector("nav.sidebar-rail");
    if (!rail) return;
    var btns = rail.querySelectorAll(
      "a.sidebar-new-session, button[data-navigation-view], button[data-portal-rail-btn]"
    );
    for (var i = 0; i < btns.length; i++) {
      var b = btns[i];
      if (b.querySelector("[data-portal-rail-label]")) continue;
      if ((b.textContent || "").trim()) continue; // 已有文字跳过
      var name = portalBtnName(b, b.closest("openclaw-tooltip"));
      if (!name) continue;
      var sp = document.createElement("span");
      sp.className = "portal-rail-label";
      sp.setAttribute("data-portal-rail-label", "true");
      sp.textContent = name;
      b.appendChild(sp);
    }
  }

  function stripOwnerTitles() {
    var chips = document.querySelectorAll(
      "openclaw-session-owner-chip[title], .session-owner-chip[title], .session-owner-stack[title]"
    );
    for (var i = 0; i < chips.length; i++) chips[i].removeAttribute("title");
  }

  function injectSideBrand() {
    // v12：已废弃（右侧面板为隐藏功能，品牌改到左侧 rail 官方智能体卡，见 brandAgentCard）
  }

  // v11.3（2026-11-27 用户定案：不暴露底层技术栈）：浏览器标签页标题去 OpenClaw 化。
  // 官方 syncDocumentTitle() 用 theme.branding.brandName（默认 "OpenClaw"）写 document.title
  // （格式如 "OpenClaw Control" / "<会话> · OpenClaw"，部署 bundle @417637 已验证）。
  // 主题品牌化需 per-profile 预置（官方 theme 系统），此处用轻量标题覆盖兜底：
  // 出现 "OpenClaw" / "AgentPortal" 即替换为 "AgentVerseOS"（v14）。rAF tick 覆盖路由切换
  // （DOM 变更必触发），1s interval 兜底无 DOM 变更的标题改写。
  var BRAND_TITLE = "AgentVerseOS";
  var titleTimer = 0;
  function fixDocumentTitle() {
    var t = document.title;
    if (!t) return;
    if (t.indexOf("OpenClaw") !== -1) t = t.split("OpenClaw").join(BRAND_TITLE);
    if (t.indexOf("AgentPortal") !== -1) t = t.split("AgentPortal").join(BRAND_TITLE);
    if (document.title !== t) document.title = t;
  }

  function injectPatchCss() {
    if (document.getElementById("portal-features-css-v11")) return;
    var st = document.createElement("style");
    st.id = "portal-features-css-v11";
    st.textContent = '[data-value="wake"]{display:inline-flex !important}';
    (document.head || document.documentElement).appendChild(st);
  }

  var scheduled = false;
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(function () {
      scheduled = false;
      applySessionMenuTrim();
      ensureRightPanelClosed();
      syncRailExpand();
      brandAgentCard();
      injectRailToggle();
      labelRailButtons();
      stripOwnerTitles();
      injectSideBrand();
      fixDocumentTitle();
    });
  }

  function start() {
    injectPatchCss();
    schedule();
    fixDocumentTitle();
    titleTimer = window.setInterval(fixDocumentTitle, 1000);
    if (document.body) {
      new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
