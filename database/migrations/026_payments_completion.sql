-- SmartPark: wallet top-ups and withdrawals, pass / EV / extension payments, host shares,
-- corporate invoices, no-shows, plate-based gate entry and browser push.

ALTER TABLE wallet_transactions
  MODIFY COLUMN entry_type ENUM('booking_refund','booking_payment','overstay_charge','topup','withdrawal','withdrawal_reversal',
    'booking_extension','subscription_payment','subscription_refund','ev_charge','referral_reward','host_share',
    'host_share_reversal','corporate_payment','corporate_reimbursement') NOT NULL;

CREATE TABLE IF NOT EXISTS wallet_topups (
  id CHAR(36) PRIMARY KEY,
  user_id CHAR(36) NOT NULL,
  currency CHAR(3) NOT NULL DEFAULT 'INR',
  amount DECIMAL(12,2) NOT NULL,
  provider VARCHAR(60) NOT NULL,
  provider_order_id VARCHAR(180) NULL,
  provider_payment_id VARCHAR(180) NULL,
  status ENUM('pending','paid','failed') NOT NULL DEFAULT 'pending',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  paid_at DATETIME(3) NULL,
  UNIQUE KEY uq_topup_order (provider, provider_order_id),
  UNIQUE KEY uq_topup_payment (provider, provider_payment_id),
  CONSTRAINT fk_topup_user FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS wallet_withdrawals (
  id CHAR(36) PRIMARY KEY,
  user_id CHAR(36) NOT NULL,
  currency CHAR(3) NOT NULL DEFAULT 'INR',
  amount DECIMAL(12,2) NOT NULL,
  destination VARCHAR(200) NOT NULL,
  status ENUM('requested','paid','rejected') NOT NULL DEFAULT 'requested',
  reference VARCHAR(180) NULL,
  reviewed_by_user_id CHAR(36) NULL,
  reviewed_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_withdrawals_status (status, created_at),
  CONSTRAINT fk_withdrawal_user FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB;

-- Money owed to a facility owner once the driver's wallet is no longer in debt.
CREATE TABLE IF NOT EXISTS host_shares (
  id CHAR(36) PRIMARY KEY,
  source_key VARCHAR(160) NOT NULL UNIQUE,
  owner_user_id CHAR(36) NOT NULL,
  payer_user_id CHAR(36) NOT NULL,
  currency CHAR(3) NOT NULL,
  amount DECIMAL(12,2) NOT NULL,
  booking_id CHAR(36) NULL,
  description VARCHAR(500) NOT NULL,
  -- Refundable sales are held until they can no longer be cancelled.
  available_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  paid_at DATETIME(3) NULL,
  INDEX idx_host_shares_unpaid (paid_at, payer_user_id),
  CONSTRAINT fk_host_share_owner FOREIGN KEY (owner_user_id) REFERENCES users(id),
  CONSTRAINT fk_host_share_payer FOREIGN KEY (payer_user_id) REFERENCES users(id)
) ENGINE=InnoDB;

ALTER TABLE ev_charging_sessions
  ADD COLUMN payment_status ENUM('unpaid','paid') NOT NULL DEFAULT 'unpaid',
  ADD COLUMN paid_at DATETIME(3) NULL;

ALTER TABLE referral_rewards
  MODIFY COLUMN status ENUM('available','reversed','redeemed') NOT NULL DEFAULT 'available';

CREATE TABLE IF NOT EXISTS corporate_invoices (
  id CHAR(36) PRIMARY KEY,
  corporate_account_id CHAR(36) NOT NULL,
  period_month CHAR(7) NOT NULL,
  currency CHAR(3) NOT NULL,
  total_amount DECIMAL(12,2) NOT NULL,
  line_items JSON NOT NULL,
  status ENUM('issued','paid') NOT NULL DEFAULT 'issued',
  created_by_user_id CHAR(36) NOT NULL,
  paid_by_user_id CHAR(36) NULL,
  paid_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_corporate_invoice_period (corporate_account_id, period_month, currency),
  CONSTRAINT fk_corporate_invoice_account FOREIGN KEY (corporate_account_id) REFERENCES corporate_accounts(id)
) ENGINE=InnoDB;

ALTER TABLE bookings
  MODIFY COLUMN status ENUM('held','pending_payment','confirmed','checked_in','completed','cancelled','expired','payment_failed','no_show') NOT NULL DEFAULT 'held';

ALTER TABLE parking_sessions
  MODIFY COLUMN entry_source ENUM('qr','attendant','manual','other','anpr') NOT NULL DEFAULT 'attendant';

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id CHAR(36) PRIMARY KEY,
  user_id CHAR(36) NOT NULL,
  endpoint VARCHAR(1000) NOT NULL,
  endpoint_hash CHAR(64) NOT NULL UNIQUE,
  last_pushed_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_push_user (user_id),
  CONSTRAINT fk_push_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;
