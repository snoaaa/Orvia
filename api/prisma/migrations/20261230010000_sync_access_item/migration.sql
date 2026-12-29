-- The user's roles and permissions become part of the sync (#285). First in the list: it is sent before the rest.
ALTER TABLE `sync_feed_items` MODIFY `entity_type` ENUM('access', 'space', 'document', 'conversation', 'message', 'saved_answer') NOT NULL;
