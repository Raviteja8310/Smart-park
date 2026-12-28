"""Camera-frame plate OCR with conservative confidence and blur recovery."""
from __future__ import annotations

import logging
import re
import threading
import time
from datetime import datetime, timezone
from statistics import mean
from typing import Any
from uuid import uuid4

import cv2
import httpx
import numpy as np

log = logging.getLogger("smartpark.vision.plate")


def normalize_plate_text(value: object) -> str:
    return re.sub(r"[^A-Z0-9]", "", str(value or "").upper())


def _mean_confidence(value: object) -> float:
    if isinstance(value, (list, tuple, np.ndarray)):
        values = [float(item) for item in value if item is not None]
        return mean(values) if values else 0.0
    try:
        return float(value or 0.0)
    except (TypeError, ValueError):
        return 0.0


def enhance_soft_frame(frame: np.ndarray) -> np.ndarray:
    """Upscale and recover local contrast when a webcam frame is visibly soft."""
    height, width = frame.shape[:2]
    scale = min(2.0, 1280 / max(1, width)) if width < 1280 else 1.0
    enlarged = cv2.resize(frame, None, fx=scale, fy=scale, interpolation=cv2.INTER_CUBIC) if scale > 1 else frame.copy()
    lab = cv2.cvtColor(enlarged, cv2.COLOR_BGR2LAB)
    lightness, channel_a, channel_b = cv2.split(lab)
    lightness = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8)).apply(lightness)
    contrasted = cv2.cvtColor(cv2.merge((lightness, channel_a, channel_b)), cv2.COLOR_LAB2BGR)
    blurred = cv2.GaussianBlur(contrasted, (0, 0), 1.2)
    return cv2.addWeighted(contrasted, 1.6, blurred, -0.6, 0)


class PlateRecognitionService:
    def __init__(self, api_url: str, token: str, *, repeat_suppression_seconds: int = 45):
        self.api_url = api_url.rstrip("/")
        self.repeat_suppression_seconds = max(10, repeat_suppression_seconds)
        self._client = httpx.Client(timeout=httpx.Timeout(10.0, connect=3.0), headers={"Authorization": f"Bearer {token}"})
        self._model: Any | None = None
        self._model_lock = threading.Lock()
        self._inference_lock = threading.Lock()
        self._recent: dict[tuple[str, str], float] = {}

    def _get_model(self):
        with self._model_lock:
            if self._model is not None:
                return self._model
            try:
                from fast_alpr import ALPR
            except ImportError as exc:
                raise RuntimeError("Plate OCR is not installed. Install services/vision/requirements.txt and restart the vision service.") from exc
            try:
                self._model = ALPR(detector_conf_thresh=0.16, ocr_device="cpu")
            except Exception as exc:
                raise RuntimeError(f"Could not initialize the plate recognition models: {exc}") from exc
            return self._model

    @staticmethod
    def _read_candidates(results: list[Any]) -> dict[str, dict[str, float | str]]:
        candidates: dict[str, dict[str, float | str]] = {}
        for result in results:
            ocr = getattr(result, "ocr", None)
            text = normalize_plate_text(getattr(ocr, "text", ""))
            if not 2 <= len(text) <= 24:
                continue
            ocr_confidence = _mean_confidence(getattr(ocr, "confidence", 0.0))
            detection_confidence = _mean_confidence(getattr(getattr(result, "detection", None), "confidence", 0.0))
            confidence = min(ocr_confidence, detection_confidence)
            candidate = {
                "plateText": text,
                "confidence": round(confidence, 4),
                "ocrConfidence": round(ocr_confidence, 4),
                "detectionConfidence": round(detection_confidence, 4),
            }
            if text not in candidates or confidence > float(candidates[text]["confidence"]):
                candidates[text] = candidate
        return candidates

    def _predict(self, frame: np.ndarray) -> tuple[dict[str, dict[str, float | str]], bool, float]:
        model = self._get_model()
        with self._inference_lock:
            primary = self._read_candidates(model.predict(frame))
            blur_score = cv2.Laplacian(cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY), cv2.CV_64F).var()
            if blur_score >= 100 and primary and max(float(item["confidence"]) for item in primary.values()) >= 0.55:
                return primary, False, float(blur_score)
            enhanced = self._read_candidates(model.predict(enhance_soft_frame(frame)))
        for plate, candidate in enhanced.items():
            if plate not in primary or float(candidate["confidence"]) > float(primary[plate]["confidence"]):
                primary[plate] = candidate
        return primary, True, float(blur_score)

    def scan(self, camera_id: str, frame: np.ndarray) -> dict[str, object]:
        predictions, enhanced_frame, blur_score = self._predict(frame)
        candidates = [dict(candidate) for candidate in predictions.values()]
        now = time.monotonic()
        for candidate in candidates:
            plate = str(candidate["plateText"])
            key = (camera_id, plate)
            last_seen = self._recent.get(key)
            candidate["eventRecorded"] = False
            if last_seen is not None and now - last_seen < self.repeat_suppression_seconds:
                continue
            payload = {
                "cameraId": camera_id,
                "plateText": plate,
                "confidence": float(candidate["confidence"]),
                "direction": "unknown",
                "observedAt": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
                "providerEventId": f"webcam-{camera_id[:8]}-{uuid4().hex}",
            }
            response = self._client.post(f"{self.api_url}/plate-events", json=payload)
            response.raise_for_status()
            match = response.json()
            candidate["eventRecorded"] = not bool(match.get("duplicate"))
            candidate["matchStatus"] = match.get("matchStatus")
            self._recent[key] = now
        cutoff = now - self.repeat_suppression_seconds * 4
        self._recent = {key: value for key, value in self._recent.items() if value >= cutoff}
        return {
            "candidates": candidates,
            "enhancedFrame": enhanced_frame,
            "blurScore": round(blur_score, 2),
            "scannedAt": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        }