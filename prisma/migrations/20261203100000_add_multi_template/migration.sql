SET NAMES utf8mb4;
-- 多模板管理（2026-12-03 二期）：模板按 name 分线版本化 + 活跃指针 + 同步记录模板标识。
-- 与本项目惯例一致：手工 DDL 应用，迁移文件仅作记录。

-- agent_template：新增 name（模板标识），版本唯一键从 version 改为 (name, version)
ALTER TABLE `agent_template`
  ADD COLUMN `name` varchar(64) NOT NULL DEFAULT 'default' AFTER `id`;
ALTER TABLE `agent_template` DROP INDEX `agent_template_version_key`;
ALTER TABLE `agent_template` ADD UNIQUE KEY `agent_template_name_version_key` (`name`, `version`);
-- 存量 v1~v9 已由 DEFAULT 'default' 回填，无需额外 UPDATE。

-- oc_tenant_sync：记录最后同步的模板标识（避免跨模板同版本号对账混淆）
ALTER TABLE `oc_tenant_sync`
  ADD COLUMN `template_name` varchar(64) NOT NULL DEFAULT 'default' AFTER `tenant_id`;

-- 活跃模板指针（复用 oc_setting，同 active_image 模式）；缺省 default
INSERT INTO `oc_setting` (`key`, `value`, `updated_at`)
VALUES ('agent_template.active', 'default', CURRENT_TIMESTAMP(3))
ON DUPLICATE KEY UPDATE `value` = `value`;