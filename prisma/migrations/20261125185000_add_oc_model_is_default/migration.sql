-- 模型目录加"默认主模型"标记（全局唯一，应用层保证）
ALTER TABLE `oc_model` ADD COLUMN `is_default` TINYINT(1) NOT NULL DEFAULT 0;
