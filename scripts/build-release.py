"""Build the public ZIP from an explicit manifest; never scan local user data."""

from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


PROJECT_ROOT = Path(__file__).resolve().parents[1]
ARCHIVE_NAME = "AIChat.zip"
CHECKSUM_NAME = "SHA256SUMS.txt"
ARCHIVE_ROOT = "AIChat"


def release_files():
    """Return validated project files; invalid entries abort before any output."""
    entries = (PROJECT_ROOT / "release-files.txt").read_text().splitlines()
    paths = [Path(entry.strip()) for entry in entries if entry.strip()]
    if not paths:
        raise ValueError("Empty release manifest")
    if len(paths) != len(set(paths)):
        raise ValueError("Duplicate release manifest entry")
    for relative_path in paths:
        if relative_path.is_absolute() or ".." in relative_path.parts:
            raise ValueError(f"Invalid release path: {relative_path}")
        source = PROJECT_ROOT / relative_path
        is_project_file = source.resolve().is_relative_to(PROJECT_ROOT)
        if source.is_symlink() or not is_project_file:
            raise ValueError(f"Release path escapes project: {relative_path}")
        if not source.is_file():
            raise ValueError(f"Missing release file: {relative_path}")
    return sorted(paths)


def write_archive(paths, archive):
    """Copy public files into one ZIP with stable names and file metadata."""
    with ZipFile(archive, "w", compression=ZIP_DEFLATED) as bundle:
        for relative_path in paths:
            entry = ZipInfo(f"{ARCHIVE_ROOT}/{relative_path.as_posix()}")
            entry.compress_type = ZIP_DEFLATED
            entry.external_attr = 0o100644 << 16
            bundle.writestr(entry, (PROJECT_ROOT / relative_path).read_bytes())


def build_release():
    """Write dist/AIChat.zip and its checksum; raise on incomplete packaging.

    Only manifest entries are copied. Existing release outputs are replaced after
    ZIP creation succeeds. No application, database or network service is started.
    Fixed ZIP metadata keeps identical source files reproducible.
    """
    paths = release_files()
    output = PROJECT_ROOT / "dist"
    output.mkdir(exist_ok=True)
    with TemporaryDirectory(prefix=".aichat-release-", dir=output) as temporary:
        archive = Path(temporary) / ARCHIVE_NAME
        write_archive(paths, archive)
        digest = sha256(archive.read_bytes()).hexdigest()
        checksum = Path(temporary) / CHECKSUM_NAME
        checksum.write_text(f"{digest}  {ARCHIVE_NAME}\n", encoding="utf-8")
        archive.replace(output / ARCHIVE_NAME)
        checksum.replace(output / CHECKSUM_NAME)
    print(f"Built {output / ARCHIVE_NAME} ({len(paths)} files)")
    print(f"SHA-256: {digest}")


if __name__ == "__main__":
    build_release()
