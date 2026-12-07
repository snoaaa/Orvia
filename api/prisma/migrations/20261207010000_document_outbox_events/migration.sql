-- Transactional outbox for document lifecycle events dispatched to the RAG service (#223).

-- CreateTable
CREATE TABLE `document_outbox_events` (
    `id` VARCHAR(191) NOT NULL,
    `event_type` VARCHAR(48) NOT NULL,
    `action` VARCHAR(24) NOT NULL,
    `idempotency_key` VARCHAR(128) NOT NULL,
    `request_id` VARCHAR(128) NULL,
    `school_id` VARCHAR(191) NOT NULL,
    `space_id` VARCHAR(191) NOT NULL,
    `document_id` VARCHAR(191) NULL,
    `version_id` VARCHAR(191) NULL,
    `version_no` INTEGER NULL,
    `payload` JSON NOT NULL,
    `status` ENUM('pending', 'processing', 'processed', 'dead_letter') NOT NULL DEFAULT 'pending',
    `attempts` INTEGER NOT NULL DEFAULT 0,
    `max_attempts` INTEGER NOT NULL DEFAULT 10,
    `next_attempt_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `locked_at` DATETIME(3) NULL,
    `locked_by` VARCHAR(128) NULL,
    `processed_at` DATETIME(3) NULL,
    `last_error` TEXT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `document_outbox_events_idempotency_key_key`(`idempotency_key`),
    INDEX `document_outbox_events_status_next_attempt_at_created_at_idx`(`status`, `next_attempt_at`, `created_at`),
    INDEX `document_outbox_events_status_locked_at_idx`(`status`, `locked_at`),
    INDEX `document_outbox_events_document_id_created_at_idx`(`document_id`, `created_at`),
    INDEX `document_outbox_events_space_id_created_at_idx`(`space_id`, `created_at`),
    INDEX `document_outbox_events_school_id_created_at_idx`(`school_id`, `created_at`),
    INDEX `document_outbox_events_event_type_created_at_idx`(`event_type`, `created_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
