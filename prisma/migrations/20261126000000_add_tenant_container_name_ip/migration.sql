-- 租户容器地址可编辑（2026-11-26）：容器名/IP 落库，NULL = 保持派生值
ALTER TABLE `sys_tenant` ADD COLUMN `container_name` VARCHAR(191) NULL;
ALTER TABLE `sys_tenant` ADD COLUMN `container_ip` VARCHAR(64) NULL;
