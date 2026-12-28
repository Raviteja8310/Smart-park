-- SmartPark: user wallet (cancellation refunds and overstay charges) and camera-detected overstays.
-- A negative wallet balance is an amount the user still owes.

CREATE TABLE IF NOT EXISTS wallet_accounts (
  user_id CHAR(36) NOT NULL,
  currency CHAR(3) NOT NULL DEFAULT 'INR',
  balance DECIMAL(12,2) NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (user_id, currency),
  CONSTRAINT fk_wallet_user FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS wallet_transactions (
  id CHAR(36) PRIMARY KEY,
  user_id CHAR(36) NOT NULL,
  currency CHAR(3) NOT NULL,
  entry_type ENUM('booking_refund','booking_payment','overstay_charge') NOT NULL,
  amount DECIMAL(12,2) NOT NULL,
  balance_after DECIMAL(12,2) NOT NULL,
  booking_id CHAR(36) NULL,
  idempotency_key VARCHAR(160) NOT NULL,
  description VARCHAR(500) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_wallet_idempotency (idempotency_key),
  INDEX idx_wallet_tx_user (user_id, created_at),
  CONSTRAINT fk_wallet_tx_user FOREIGN KEY (user_id) REFERENCES users(id),
  CONSTRAINT fk_wallet_tx_booking FOREIGN KEY (booking_id) REFERENCES bookings(id)
) ENGINE=InnoDB;

ALTER TABLE overstay_incidents
  MODIFY COLUMN session_id CHAR(36) NULL,
  ADD COLUMN detected_by ENUM('gate','camera') NOT NULL DEFAULT 'gate' AFTER status,
  ADD COLUMN charge_amount DECIMAL(12,2) NOT NULL DEFAULT 0 AFTER minutes_overdue,
  ADD COLUMN charged_at DATETIME(3) NULL AFTER charge_amount,
  ADD UNIQUE KEY uq_overstay_booking (booking_id);
