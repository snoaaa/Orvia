-- Rolling conversation summary returned by the RAG service and sent back with the next question (#251).
-- Additive and nullable: existing rows and the previous API version keep working.
ALTER TABLE `conversations` ADD COLUMN `rolling_summary` TEXT NULL;
ALTER TABLE `conversations` ADD COLUMN `rolling_summary_updated_at` DATETIME(3) NULL;
