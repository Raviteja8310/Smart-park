ALTER TABLE cameras
  ADD COLUMN deleted_at DATETIME(3) NULL,
  ADD INDEX idx_cameras_lot_deleted (parking_lot_id, deleted_at);