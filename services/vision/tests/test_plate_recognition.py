from types import SimpleNamespace
import unittest
from unittest.mock import Mock

import numpy as np

from smartpark_vision.plate_recognition import PlateRecognitionService, enhance_soft_frame, normalize_plate_text


class PlateRecognitionTests(unittest.TestCase):
    def test_normalizes_plate_text(self):
        self.assertEqual(normalize_plate_text("ab-12 cd 3456"), "AB12CD3456")

    def test_soft_frame_enhancement_upscales_and_returns_bgr(self):
        frame = np.full((240, 320, 3), 100, dtype=np.uint8)
        enhanced = enhance_soft_frame(frame)

        self.assertEqual(enhanced.shape, (480, 640, 3))
        self.assertEqual(enhanced.dtype, np.uint8)

    def test_extracts_conservative_combined_confidence(self):
        result = SimpleNamespace(
            detection=SimpleNamespace(confidence=0.91),
            ocr=SimpleNamespace(text="ab-123", confidence=[0.9, 0.8, 0.7]),
        )

        candidates = PlateRecognitionService._read_candidates([result])

        self.assertEqual(candidates["AB123"]["confidence"], 0.8)
        self.assertEqual(candidates["AB123"]["detectionConfidence"], 0.91)

    def test_suppresses_repeat_reads_for_same_camera(self):
        service = PlateRecognitionService("http://api.test/api/vision/service", "token")
        response = Mock()
        response.json.return_value = {"eventId": "event-1", "matchStatus": "review_required"}
        service._client = Mock()
        service._client.post.return_value = response
        service._predict = Mock(return_value=({"AB123": {"plateText": "AB123", "confidence": 0.6}}, False, 200.0))
        frame = np.zeros((80, 120, 3), dtype=np.uint8)

        first = service.scan("camera-a", frame)
        second = service.scan("camera-a", frame)

        self.assertTrue(first["candidates"][0]["eventRecorded"])
        self.assertFalse(second["candidates"][0]["eventRecorded"])
        service._client.post.assert_called_once()
        service._client.close()


if __name__ == "__main__":
    unittest.main()