SET NAMES utf8mb4;
-- 标准清单：技能条目增加「依赖声明」（2026-12-11）
-- requirements.txt 写法，每行一个包，可带版本要求；空 = 只用公共依赖。
-- 自研技能宿主目录有 requirements.txt 时以文件为准，这里存上传时读到的副本。
ALTER TABLE `oc_package` ADD COLUMN `deps` text NULL AFTER `version`;
