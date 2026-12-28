from pathlib import Path
import unittest
from unittest.mock import patch
from unittest.mock import Mock

import numpy as np

from smartpark_vision.worker import CameraWorker


class BrowserFrameWorkerTests(unittest.TestCase):
    def make_worker(self, source, model):
        config = {
            "id": "camera-123",
            "name": "Test camera",
            "streamReference": source,
            "confidenceThreshold": 0.25,
            "regions": [{"slotId": "slot-1", "slotCode": "A1", "points": [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]}],
        }
        worker = CameraWorker(
            config,
            api_url="http://127.0.0.1:4000/api/vision/service",
            token="test-token",
            media_root=Path.cwd(),
            allow_rtsp=False,
            model=model,
            detection_interval_seconds=1.0,
            stable_frames=1,
            heartbeat_seconds=10,
        )
        worker._publish = Mock()
        self.addCleanup(worker._client.close)
        return worker

    def test_browser_worker_processes_and_publishes_frames(self):
        frame = np.zeros((48, 64, 3), dtype=np.uint8)
        model = Mock()
        model.detect.return_value = ({"slot-1": ("occupied", 0.9)}, frame.copy())
        worker = self.make_worker("browser", model)

        self.assertTrue(worker.process_browser_frame(frame))
        self.assertEqual(worker._publish.call_args.args[0][0]["observedState"], "occupied")
        self.assertIsNotNone(worker.preview())

    def test_non_browser_worker_rejects_browser_frames(self):
        frame = np.zeros((48, 64, 3), dtype=np.uint8)
        worker = self.make_worker("0", Mock())

        self.assertFalse(worker.process_browser_frame(frame))
        worker._publish.assert_not_called()

    def test_browser_worker_runs_model_at_one_second_intervals(self):
        frame = np.zeros((48, 64, 3), dtype=np.uint8)
        model = Mock()
        model.detect.return_value = ({"slot-1": ("empty", 0.9)}, frame.copy())
        worker = self.make_worker("browser", model)

        with patch("smartpark_vision.worker.time.monotonic", side_effect=[10.0, 10.5, 11.01]):
            worker.process_browser_frame(frame)
            worker.process_browser_frame(frame)
            worker.process_browser_frame(frame)

        self.assertEqual(model.detect.call_count, 2)


if __name__ == "__main__":
    unittest.main()