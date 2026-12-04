# Synthetic image fixtures

`solid-blue-20x20.jpg` is a 20×20 solid blue RGB image generated locally from a binary PPM (`P6`, maximum channel value 255, each pixel `0 0 255`) with macOS `sips -s format jpeg`. It contains no user content.

The fixed JPEG lets runtime tests verify exact image bytes without requiring a native image encoder at test time. Keep the original bytes intact; MIME type, base64 fidelity and text/binary rejection remain tested by `agent-runtime.test.js`.
