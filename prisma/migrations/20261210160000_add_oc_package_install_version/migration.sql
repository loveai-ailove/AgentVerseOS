SET NAMES utf8mb4;
-- 标准清单：安装记录增加「安装时的版本」快照（2026-12-10）
-- ClawHub 技能按清单指定的版本安装（不再每次取上游最新）；自研技能记录源目录的内容指纹。
-- 快照与当前应装值不一致时，下发 / 启动补装会自动重装。
ALTER TABLE `oc_package_install` ADD COLUMN `version` varchar(64) NULL AFTER `spec`;
