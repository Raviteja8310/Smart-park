-- SmartPark: UPJ motorcycle detector mode for cameras. Migration 007 is already applied on existing databases, so this is additive.

ALTER TABLE cameras
  MODIFY COLUMN detector_mode ENUM('yolo', 'upj') NOT NULL DEFAULT 'upj',
  ADD COLUMN detector_config JSON NULL AFTER confidence_threshold;
