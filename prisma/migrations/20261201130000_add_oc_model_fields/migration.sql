-- 模型目录字段对齐 AgentVerse ai_model 管理页（2026-12-01）
-- 只加列，不改主键 id（provider/modelId 仍供 openclaw.json 下发使用）

ALTER TABLE `oc_model`
  ADD COLUMN `code` VARCHAR(128) NOT NULL DEFAULT '' AFTER `id`,
  ADD COLUMN `type` VARCHAR(16) NOT NULL DEFAULT 'LLM' AFTER `code`,
  ADD COLUMN `max_response` INT NULL AFTER `ctx`,
  ADD COLUMN `quote_max_token` INT NULL AFTER `max_response`,
  ADD COLUMN `max_temperature` DOUBLE NULL AFTER `quote_max_token`,
  ADD COLUMN `default_system_prompt` TEXT NULL AFTER `max_temperature`,
  ADD COLUMN `default_config` TEXT NULL AFTER `default_system_prompt`,
  ADD COLUMN `embedding_dimension` INT NULL AFTER `default_config`,
  ADD COLUMN `embedding_max_token` INT NULL AFTER `embedding_dimension`,
  ADD COLUMN `remark` VARCHAR(255) NULL AFTER `embedding_max_token`,
  ADD COLUMN `sort` INT NOT NULL DEFAULT 0 AFTER `remark`;

-- 存量数据回填编码：用 id 的连字符形式（provider-model，天然唯一）
UPDATE `oc_model` SET `code` = SUBSTRING(REPLACE(`id`, '/', '-'), 1, 128) WHERE `code` = '';

CREATE INDEX `oc_model_code_idx` ON `oc_model`(`code`);
CREATE INDEX `oc_model_type_idx` ON `oc_model`(`type`);
