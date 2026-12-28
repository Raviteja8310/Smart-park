-- SmartPark: an EV charger can be tied to one parking space of its facility.

ALTER TABLE ev_chargers
  ADD COLUMN slot_id CHAR(36) NULL AFTER parking_lot_id,
  ADD CONSTRAINT fk_ev_charger_slot FOREIGN KEY (slot_id) REFERENCES parking_slots(id) ON DELETE SET NULL;
