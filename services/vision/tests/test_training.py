from pathlib import Path
import tempfile
import unittest

import numpy as np

from smartpark_vision.training import CameraTrainingManager, crop_slot


class CameraTrainingDataTests(unittest.TestCase):
    def test_crop_slot_masks_pixels_outside_the_mapped_region(self):
        frame = np.full((100, 100, 3), 255, dtype=np.uint8)
        crop = crop_slot(frame, [[0.2, 0.2], [0.8, 0.2], [0.6, 0.8], [0.4, 0.8]])

        self.assertEqual(crop.shape, (60, 60, 3))
        self.assertTrue(np.all(crop[-1, 0] == 0))
        self.assertTrue(np.all(crop[30, 30] == 255))

    def test_examples_are_counted_by_camera_slot_and_label(self):
        with tempfile.TemporaryDirectory() as directory:
            manager = CameraTrainingManager(Path(directory), lambda _camera_id, _model_path: None, minimum_per_state=2)
            frame = np.full((100, 100, 3), 120, dtype=np.uint8)
            points = [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]

            status = manager.save_example("camera-a", "slot-a", "available", frame, points)
            status = manager.save_example("camera-a", "slot-b", "occupied", frame, points)

            self.assertEqual(status["counts"], {"available": 1, "occupied": 1})
            self.assertFalse(status["canTrain"])

    def test_rejects_invalid_state_labels(self):
        with tempfile.TemporaryDirectory() as directory:
            manager = CameraTrainingManager(Path(directory), lambda _camera_id, _model_path: None)
            with self.assertRaisesRegex(ValueError, "available or occupied"):
                manager.save_example("camera-a", "slot-a", "empty", np.zeros((20, 20, 3), dtype=np.uint8), [[0, 0], [1, 0], [1, 1]])


if __name__ == "__main__":
    unittest.main()