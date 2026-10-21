import datetime as dt
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import cninfo_documents as cn


class DocumentTests(unittest.TestCase):
    def fixture(self, title="2025年半年度报告（修订版）"):
        return {
            "secCode": "600000",
            "secName": "证券",
            "orgId": "official-org",
            "announcementId": "123",
            "announcementTitle": title,
            "announcementTime": dt.datetime(2025, 8, 7, tzinfo=cn.TZ).timestamp()
            * 1000,
            "adjunctUrl": "finalpage/2025-08-07/123.PDF",
        }

    def test_report_index_keeps_original_identity_date_precision_and_revision_without_inventing_financial_metrics(
        self,
    ):
        responses = [
            (
                [{"code": "600000", "category": "A股", "orgId": "official-org"}],
                {"sha256": "mapping"},
            ),
            (
                {
                    "announcements": [self.fixture(), self.fixture("董事会决议")],
                    "totalAnnouncement": 2,
                    "hasMore": False,
                },
                {"sha256": "receipt"},
            ),
        ]
        with patch.object(cn, "post", side_effect=responses) as post:
            result = cn.fetch_documents(
                "financials",
                {"code": "600000.SH", "start": "2025-08-01", "end": "2025-08-31"},
            )
        self.assertEqual(len(result["data"]), 1)
        row = result["data"][0]
        self.assertEqual(row["reportPeriod"], "2025-06-30")
        self.assertTrue(row["isRevision"])
        self.assertEqual(row["publicationDate"], "2025-08-07")
        self.assertIsNone(row["firstPublishedAt"])
        self.assertIsNone(row["publishedAt"])
        self.assertEqual(row["receiptSha256"], "receipt")
        self.assertEqual(len(result["rawReceipts"]), 2)
        self.assertTrue(result["missing"])
        self.assertEqual(post.call_args.args[1]["stock"], "600000,official-org")

    def test_foreign_security_and_arbitrary_document_url_are_rejected(self):
        for field, value in [
            ("secCode", "000001"),
            ("adjunctUrl", "https://attacker.invalid/file"),
        ]:
            record = {**self.fixture(), field: value}
            with patch.object(
                cn,
                "post",
                side_effect=[
                    (
                        [
                            {
                                "code": "600000",
                                "category": "A股",
                                "orgId": "official-org",
                            }
                        ],
                        {},
                    ),
                    (
                        {"announcements": [record], "totalAnnouncement": 1},
                        {"sha256": "receipt"},
                    ),
                ],
            ):
                with self.assertRaises(ValueError):
                    cn.fetch_documents(
                        "announcements",
                        {
                            "code": "600000.SH",
                            "start": "2025-08-01",
                            "end": "2025-08-31",
                        },
                    )
