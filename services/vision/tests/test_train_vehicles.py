import tempfile
import unittest
from pathlib import Path

from train_vehicles import merge_datasets


class MergeDatasetTests(unittest.TestCase):
    def make_dataset(self, root: Path, names: str, label: str) -> Path:
        for split in ("train", "valid"):
            (root / split / "images").mkdir(parents=True)
            (root / split / "labels").mkdir(parents=True)
            (root / split / "images" / "a.jpg").write_bytes(b"image")
            (root / split / "labels" / "a.txt").write_text(label, encoding="utf-8")
        (root / "data.yaml").write_text(f"names: {names}\n", encoding="utf-8")
        return root

    def test_classes_are_matched_by_name_and_others_dropped(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            motor = self.make_dataset(root / "motor", "['motor']", "0 0.5 0.5 0.1 0.1")
            cars = self.make_dataset(root / "cars", "['person', 'Truck', 'car']",
                                     "0 0.1 0.1 0.1 0.1\n1 0.2 0.2 0.1 0.1\n2 0.3 0.3 0.1 0.1")

            counts = merge_datasets([motor, cars], root / "out")

            self.assertEqual(counts["train"], {"motorcycle": 1, "truck": 1, "car": 1})
            labels = root / "out" / "train" / "labels"
            self.assertEqual((labels / "d0_a.txt").read_text(), "1 0.5 0.5 0.1 0.1")
            self.assertEqual((labels / "d1_a.txt").read_text(), "3 0.2 0.2 0.1 0.1\n0 0.3 0.3 0.1 0.1")


if __name__ == "__main__":
    unittest.main()
