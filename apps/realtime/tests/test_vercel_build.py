"""Exercise the build script without downloading wheels or model assets."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().parents[1] / "prepare-vercel.sh"


class VercelBuildTests(unittest.TestCase):
    def run_build(self, feature=None):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            binary = root / "bin"
            binary.mkdir()
            log = root / "commands.jsonl"
            recorder = (
                "#!/usr/bin/env python3\n"
                "import json, os, sys\n"
                "with open(os.environ['BUILD_TEST_LOG'], 'a') as f:\n"
                "    f.write(json.dumps({'command': sys.argv, "
                "'cache': os.environ.get('WHISPER_CACHE_DIR'), "
                "'pythonpath': os.environ.get('PYTHONPATH')}) + '\\n')\n"
            )
            for name in ["python", "uv"]:
                target = binary / name
                target.write_text(recorder)
                target.chmod(0o755)
            env = dict(os.environ, PATH=f"{binary}:{os.environ['PATH']}",
                       VERCEL_PYTHON_VENV_PATH=str(root), BUILD_TEST_LOG=str(log))
            env.pop("FEATURE_FREE_SPEECH", None)
            if feature is not None:
                env["FEATURE_FREE_SPEECH"] = feature
            result = subprocess.run(["sh", str(SCRIPT)], cwd=root, env=env,
                                    capture_output=True, text=True)
            commands = [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []
            return result, commands

    def test_default_build_omits_whisper_but_warms_neural_audio(self):
        result, commands = self.run_build()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(commands[0]["command"][-1], ".")
        self.assertIn("--no-deps", commands[1]["command"])
        self.assertIn("silero-vad==6.2.1", commands[1]["command"])
        self.assertIn("warm_audio_models", commands[2]["command"][-1])
        self.assertEqual(len(commands), 3)
        self.assertTrue(commands[2]["pythonpath"])
        self.assertEqual(commands[0]["command"][4], commands[2]["command"][0])

    def test_enabled_build_prepares_models_with_builder_python(self):
        for value in ["1", "true", "TRUE", "yes", "on"]:
            with self.subTest(value=value):
                result, commands = self.run_build(value)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(commands[0]["command"][-1], ".[free-speech]")
                self.assertEqual(commands[3]["command"][1:], ["-m", "realtime.prepare_free_speech"])
                self.assertEqual(commands[3]["cache"], "models")
                self.assertEqual(commands[0]["command"][4], commands[3]["command"][0])

    def test_disabled_build_does_not_prepare_models(self):
        for value in ["0", "false", "FALSE", "no", "off"]:
            with self.subTest(value=value):
                result, commands = self.run_build(value)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(len(commands), 3)
                self.assertEqual(commands[0]["command"][-1], ".")

    def test_invalid_feature_fails_before_installation(self):
        result, commands = self.run_build("typo")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("must be a boolean", result.stderr)
        self.assertEqual(commands, [])
