ALTER TABLE capture_command_events DROP CONSTRAINT capture_command_events_event_type_check;
ALTER TABLE capture_command_events ADD CONSTRAINT capture_command_events_event_type_check CHECK (
  event_type IN (
    'created', 'delivered', 'countdown_started', 'capturing', 'recording_started', 'recording_stop_requested',
    'recording_stopped', 'file_generated', 'local_persisted', 'preview_ready', 'upload_queued', 'uploading',
    'upload_verified', 'ready', 'cancelled', 'expired', 'failed', 'quarantined'
  )
);
