"""Validation for short-lived browser preview tickets issued by the Node API."""
import base64
import hashlib
import hmac
import json
import time


def read_stream_ticket(ticket: str, camera_id: str, secret: str, now: int | None = None,
                       expected_purpose: str | None = None) -> dict | None:
    if not secret or not ticket or len(ticket) > 2048:
        return None
    try:
        payload_segment, supplied_signature = ticket.split('.', 1)
        expected_signature = hmac.new(secret.encode(), payload_segment.encode(), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(expected_signature, supplied_signature):
            return None
        padding = '=' * (-len(payload_segment) % 4)
        payload = json.loads(base64.urlsafe_b64decode(payload_segment + padding))
        if not isinstance(payload, dict):
            return None
        current = int(time.time()) if now is None else int(now)
        expiry = int(payload.get('exp', 0))
        purpose_matches = expected_purpose is None or payload.get('purpose') == expected_purpose
        if payload.get('cameraId') != camera_id or not purpose_matches or not current <= expiry <= current + 300:
            return None
        return payload
    except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError):
        return None


def verify_stream_ticket(ticket: str, camera_id: str, secret: str, now: int | None = None,
                         expected_purpose: str | None = None) -> bool:
    return read_stream_ticket(ticket, camera_id, secret, now, expected_purpose) is not None
