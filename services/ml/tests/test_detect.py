"""What the detector says about a picture becomes one label for each object."""

import torch

from openannotate_ml.detect import objects_in


def test_an_object_gets_the_name_that_fits_better():
    """Given two names at one place, the surer one stays, and so does a rider on a horse."""
    swimmer, boat, rider = [0.1, 0.1, 0.3, 0.3], [0.1, 0.1, 0.3, 0.31], [0.1, 0.1, 0.3, 0.2]
    boxes = torch.tensor([swimmer, boat, rider])
    kept = objects_in(boxes, torch.tensor([0.4, 0.6, 0.3]), torch.tensor([0, 1, 2]))
    assert kept.tolist() == [1, 2]
