"""Exercise public packaging boundaries without reading real application data."""

from hashlib import sha256
from pathlib import Path
from shutil import copy2
from subprocess import run
from sys import executable
from tempfile import TemporaryDirectory
from unittest import TestCase
from zipfile import ZipFile


BUILD_SCRIPT = Path(__file__).resolve().parents[1] / "scripts/build-release.py"


class ReleaseTests(TestCase):
    def setUp(self):
        self.temporary = TemporaryDirectory(prefix="aichat-release-test-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        (self.root / "scripts").mkdir()
        self.script = self.root / "scripts/build-release.py"
        copy2(BUILD_SCRIPT, self.script)
        (self.root / "public.txt").write_text("public distribution\n")

    def build(self, manifest):
        """Run the real CLI from outside its project, capturing failure status."""
        (self.root / "release-files.txt").write_text(manifest)
        return run(
            [executable, str(self.script)], cwd=self.root.parent,
            capture_output=True, text=True, check=False,
        )

    def test_only_listed_files_are_distributed_with_a_valid_checksum(self):
        (self.root / "data").mkdir()
        (self.root / "data/private.sqlite").write_text("private chat database")
        (self.root / "agent.json").write_text('{"token":"private-token"}')
        (self.root / ".env").write_text("PRIVATE_KEY=private-key")
        (self.root / ".git").mkdir()
        (self.root / ".git/config").write_text("private remote")
        result = self.build("public.txt\n")
        self.assertEqual(result.returncode, 0, result.stderr)
        archive = self.root / "dist/AIChat.zip"
        with ZipFile(archive) as bundle:
            self.assertEqual(bundle.namelist(), ["AIChat/public.txt"])
            self.assertEqual(bundle.read("AIChat/public.txt"), b"public distribution\n")
        expected = f"{sha256(archive.read_bytes()).hexdigest()}  AIChat.zip\n"
        self.assertEqual((self.root / "dist/SHA256SUMS.txt").read_text(), expected)
        first_build = archive.read_bytes()
        result = self.build("public.txt\n")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(archive.read_bytes(), first_build)

    def test_invalid_manifests_fail_before_creating_a_download(self):
        invalid = ["", "missing.txt\n", "../outside.txt\n", "public.txt\npublic.txt\n"]
        invalid.append(str(self.root / "public.txt") + "\n")
        for manifest in invalid:
            with self.subTest(manifest=manifest):
                result = self.build(manifest)
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse((self.root / "dist").exists())

    def test_symbolic_links_are_not_distributed(self):
        (self.root / "linked.txt").symlink_to(self.root / "public.txt")
        result = self.build("linked.txt\n")
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((self.root / "dist").exists())
