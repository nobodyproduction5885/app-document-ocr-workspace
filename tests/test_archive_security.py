import io
import stat
import unittest
import zipfile

from folio_archive import ArchiveLimits, normalize_archive_path, unpack_project_archive, validate_content_type, validate_zip_entries


def build_zip(entries, compression=zipfile.ZIP_DEFLATED):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", compression=compression) as archive:
        for name, value in entries:
            archive.writestr(name, value)
    return buffer.getvalue()


class ArchiveSecurityTests(unittest.TestCase):
    def test_valid_project_archive(self):
        archive = build_zip([
            ("project.json", '{"schemaVersion": 2, "pages": []}'),
            ("sources/page-0001.png", b"image"),
        ])
        self.assertEqual(unpack_project_archive(archive)["schemaVersion"], 2)

    def test_rejects_path_variants_and_case_collisions(self):
        for name in (
            "../project.json",
            "/project.json",
            "C:/project.json",
            "folder\\project.json",
            "folder/../project.json",
            "project.json. ",
        ):
            with self.subTest(name=name), self.assertRaises(ValueError):
                normalize_archive_path(name)
        archive = build_zip([("project.json", "{}"), ("PROJECT.JSON", "{}")])
        with self.assertRaisesRegex(ValueError, "case-colliding"):
            unpack_project_archive(archive)

    def test_rejects_multiple_project_candidates(self):
        archive = build_zip([
            ("project.json", "{}"),
            ("nested/another-project.json", "{}"),
            ("nested/project.json", "{}"),
        ])
        with self.assertRaisesRegex(ValueError, "multiple project.json"):
            unpack_project_archive(archive)

    def test_rejects_symbolic_links(self):
        link = zipfile.ZipInfo("link")
        link.create_system = 3
        link.external_attr = (stat.S_IFLNK | 0o777) << 16
        project = zipfile.ZipInfo("project.json")
        project.compress_type = zipfile.ZIP_STORED

        class FakeArchive:
            def infolist(self):
                return [project, link]

        with self.assertRaisesRegex(ValueError, "symbolic link"):
            validate_zip_entries(FakeArchive())

    def test_rejects_unsupported_compression_and_encryption(self):
        project = zipfile.ZipInfo("project.json")
        project.compress_type = zipfile.ZIP_BZIP2
        encrypted = zipfile.ZipInfo("secret.txt")
        encrypted.flag_bits = 1

        class UnsupportedArchive:
            def infolist(self):
                return [project]

        class EncryptedArchive:
            def infolist(self):
                return [zipfile.ZipInfo("project.json"), encrypted]

        with self.assertRaisesRegex(ValueError, "unsupported compression"):
            validate_zip_entries(UnsupportedArchive())
        with self.assertRaisesRegex(ValueError, "Encrypted"):
            validate_zip_entries(EncryptedArchive())

    def test_rejects_member_size_total_size_and_compression_ratio(self):
        project = zipfile.ZipInfo("project.json")
        project.file_size = 20
        project.compress_size = 20

        class OneEntry:
            def infolist(self):
                return [project]

        with self.assertRaisesRegex(ValueError, "per-file"):
            validate_zip_entries(OneEntry(), ArchiveLimits(max_member_bytes=10))
        with self.assertRaisesRegex(ValueError, "total uncompressed"):
            validate_zip_entries(
                OneEntry(),
                ArchiveLimits(max_member_bytes=100, max_total_uncompressed_bytes=10),
            )

        compressed = build_zip([("project.json", "{}"), ("huge.txt", "0" * 5000)])
        with zipfile.ZipFile(io.BytesIO(compressed)) as archive:
            with self.assertRaisesRegex(ValueError, "compression ratio"):
                validate_zip_entries(
                    archive,
                    ArchiveLimits(compression_ratio_min_bytes=100, max_compression_ratio=3),
                )

    def test_content_type_validation(self):
        self.assertEqual(
            validate_content_type(
                "application/json; charset=utf-8",
                {"application/json"},
                "JSON request",
            ),
            "application/json",
        )
        with self.assertRaisesRegex(ValueError, "requires Content-Type"):
            validate_content_type("text/plain", {"application/json"}, "JSON request")


if __name__ == "__main__":
    unittest.main()
