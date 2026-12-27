import subprocess
import tempfile
import unittest
from pathlib import Path

from folio_kraken import KrakenStatus, detect_kraken, parse_kraken_alto, public_kraken_status, run_kraken_ocr


ALTO = b"""<?xml version='1.0' encoding='UTF-8'?>
<alto xmlns='http://www.loc.gov/standards/alto/ns-v4#'>
  <Layout><Page WIDTH='100' HEIGHT='100'><PrintSpace><TextBlock>
    <TextLine HPOS='10' VPOS='20' WIDTH='80' HEIGHT='15'>
      <String CONTENT='Flora' HPOS='10' VPOS='20' WIDTH='30' HEIGHT='15' WC='0.8'/>
      <SP HPOS='41' VPOS='20' WIDTH='4' HEIGHT='15'/>
      <String CONTENT='Texana' HPOS='46' VPOS='20' WIDTH='44' HEIGHT='15' WC='0.6'/>
    </TextLine>
  </TextBlock></PrintSpace></Page></Layout>
</alto>"""


class KrakenTests(unittest.TestCase):
    def test_parse_alto_preserves_line_geometry_text_and_scaled_confidence(self):
        lines, text = parse_kraken_alto(ALTO)
        self.assertEqual(text, "Flora Texana")
        self.assertEqual(lines[0]["bbox"], {"x": 10.0, "y": 20.0, "w": 80.0, "h": 15.0})
        self.assertAlmostEqual(lines[0]["confidence"], 70.0)

    def test_parse_alto_rejects_document_declarations(self):
        with self.assertRaisesRegex(ValueError, "forbidden"):
            parse_kraken_alto(b"<!DOCTYPE alto><alto/>")

    def test_parse_alto_rejects_padded_document_declarations(self):
        payload = (b" " * 5000) + b"<!DOCTYPE alto><alto/>"
        with self.assertRaisesRegex(ValueError, "forbidden"):
            parse_kraken_alto(payload)

    def test_detect_requires_explicit_model_and_public_status_never_contains_paths(self):
        with tempfile.TemporaryDirectory() as directory:
            executable = Path(directory) / "kraken"
            executable.write_bytes(b"fixture")
            runner = lambda *_args, **_kwargs: subprocess.CompletedProcess([], 0, b"kraken, version 6.0.2", b"")
            status = detect_kraken(executable, None, runner=runner)
            self.assertFalse(status.available)
            public = public_kraken_status(status)
            self.assertNotIn(str(executable), str(public))
            self.assertIn("explicitly configured", public["error"])

    def test_run_uses_safe_argument_vector_and_explicit_model(self):
        with tempfile.TemporaryDirectory() as directory:
            model = Path(directory) / "historical.mlmodel"
            model.write_bytes(b"model")
            status = KrakenStatus(True, executable="/opt/kraken", version="6.0.2", model_path=str(model), model_id="historical@sha256:test")
            captured = {}
            def runner(command, timeout):
                captured["command"] = command
                captured["timeout"] = timeout
                Path(command[3]).write_bytes(ALTO)
                return subprocess.CompletedProcess(command, 0, b"", b"")
            result = run_kraken_ocr(b"image", "png", status, runner=runner)
            self.assertEqual(captured["command"][0], "/opt/kraken")
            self.assertEqual(captured["command"][-2:], ["-m", str(model)])
            self.assertEqual(captured["timeout"], 300)
            self.assertEqual(result["text"], "Flora Texana")
            self.assertEqual(result["modelId"], status.model_id)


if __name__ == "__main__":
    unittest.main()
