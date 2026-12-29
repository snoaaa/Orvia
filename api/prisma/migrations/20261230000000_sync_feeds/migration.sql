-- The change list of each user, for GET /mobile-sync/changes (#284). Two new tables: nothing existing changes.

-- CreateTable
CREATE TABLE `sync_feeds` (
    `user_id` VARCHAR(191) NOT NULL,
    `id` VARCHAR(191) NOT NULL,
    `last_seq` INTEGER NOT NULL DEFAULT 0,
    `reconciled_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `sync_feeds_id_key`(`id`),
    PRIMARY KEY (`user_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `sync_feed_items` (
    `user_id` VARCHAR(191) NOT NULL,
    `entity_type` ENUM('space', 'document', 'conversation', 'message', 'saved_answer') NOT NULL,
    `entity_id` VARCHAR(191) NOT NULL,
    `fingerprint` CHAR(32) NOT NULL,
    `seq` INTEGER NOT NULL,
    `first_seq` INTEGER NOT NULL,
    `deleted_at` DATETIME(3) NULL,

    INDEX `sync_feed_items_user_id_seq_idx`(`user_id`, `seq`),
    PRIMARY KEY (`user_id`, `entity_type`, `entity_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `sync_feeds` ADD CONSTRAINT `sync_feeds_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `sync_feed_items` ADD CONSTRAINT `sync_feed_items_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `sync_feeds`(`user_id`) ON DELETE CASCADE ON UPDATE CASCADE;

