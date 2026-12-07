[Unit]
Description=AgentVerseOS tenant network isolation firewall (DOCKER-USER DROP rules)
After=docker.service
Wants=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
# 由 deploy/install.sh 渲染实际路径（{{NODE_BIN}} / {{NET_RULES_SCRIPT}}）
ExecStart={{NODE_BIN}} {{NET_RULES_SCRIPT}}

[Install]
WantedBy=multi-user.target
