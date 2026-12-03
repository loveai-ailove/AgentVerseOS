SET NAMES utf8mb4;
-- 模板简化（2026-12-03 用户定案）：一个模板 = 一份配置，保存即覆盖，去掉模板内版本历史。
-- 留旧配置 = 「新建模板（从当前复制）」；回滚靠模板切换，不靠版本线。
-- 与本项目惯例一致：手工 DDL 应用，迁移文件仅作记录。

-- 每个 name 只保留版本最高的一行（内容即该模板最新配置）
DELETE t FROM `agent_template` t
JOIN (SELECT `name`, MAX(`version`) AS mv FROM `agent_template` GROUP BY `name`) k
  ON t.`name` = k.`name` AND t.`version` < k.mv;

-- 唯一键 (name, version) → name；删版本列；加更新时间（覆盖式保存需要展示最后修改时间）
ALTER TABLE `agent_template` DROP INDEX `agent_template_name_version_key`;
ALTER TABLE `agent_template` DROP COLUMN `version`;
ALTER TABLE `agent_template` ADD UNIQUE KEY `agent_template_name_key` (`name`);
ALTER TABLE `agent_template`
  ADD COLUMN `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3);
UPDATE `agent_template` SET `updated_at` = `created_at`;

-- 同步记录不再记版本号（对账以内容 diff 为唯一真相）
ALTER TABLE `oc_tenant_sync` DROP COLUMN `template_version`;