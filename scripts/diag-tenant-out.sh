#!/usr/bin/env bash
# 诊断：租户容器 → 公网 的出站 SYN 源 IP 是否被 MASQUERADE
# 用法：sudo bash /home/ming/data/AgentPortal/scripts/diag-tenant-out.sh
set -u
IFACE=${IFACE:-ens33}

echo "=== 抓 $IFACE 上 host 1.1.1.1:443 的流量（双向）==="
tcpdump -i "$IFACE" -nn "host 1.1.1.1 and tcp port 443" -c 16 > /tmp/tenant-out.txt 2>&1 &
TPID=$!
sleep 2

echo "=== 从 oc-t1 容器发起 1.1.1.1:443 连接测试 ==="
docker exec oc-t1 node -e "
const net=require('net');
const s=net.connect({host:'1.1.1.1',port:443,timeout:12000});
s.on('connect',()=>{console.log('结果: OPEN');s.destroy()});
s.on('error',e=>console.log('结果: ERR',e.code));
s.on('timeout',()=>{console.log('结果: TIMEOUT');s.destroy()});
setTimeout(()=>process.exit(0),10000);"

wait $TPID 2>/dev/null
echo
echo "=== 抓包结果 ==="
cat /tmp/tenant-out.txt
echo
echo "=== 判读 ==="
grep -q "10.44.1.10.*1.1.1.1.*Flags \[S\]" /tmp/tenant-out.txt && echo "→ 出站 SYN 源 IP = 10.44.1.10（私网源，MASQUERADE 未生效 → 上游会丢包）"
grep -q "192.168.10.129.*1.1.1.1.*Flags \[S\]" /tmp/tenant-out.txt && echo "→ 出站 SYN 源 IP = 192.168.10.129（NAT 正常）"
grep -q "1.1.1.1.*Flags \[S.\]" /tmp/tenant-out.txt && echo "→ 收到 SYN-ACK 回包（公网侧可达，问题在回程/本机）"
! grep -q "Flags \[S.\]" /tmp/tenant-out.txt && echo "→ 未收到任何回包（公网侧/路由器丢弃）"
