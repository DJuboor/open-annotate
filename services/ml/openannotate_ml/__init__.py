"""Model server for OpenAnnotate."""

import os

# Labeled data is confidential, so nothing may report home. ONNX Runtime does by default. These
# are read once, when the packages are imported, so they are set before anything else.
os.environ["ORT_DISABLE_TELEMETRY"] = "1"
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
