from __future__ import annotations

import unittest

from server.credentials import Credential
from server.pipeline import JobConfig, PHASES


class PipelineContractTests(unittest.TestCase):
    def test_stable_stage_chain(self) -> None:
        self.assertEqual(
            PHASES,
            (
                "preprocessing",
                "detection",
                "ocr",
                "text_merge",
                "translation",
                "mask",
                "inpainting",
                "rendering",
            ),
        )

    def test_credential_materialization_does_not_mutate_snapshot(self) -> None:
        snapshot = {"translator": {"translator": "deepseek", "model": "deepseek-chat"}}
        config = JobConfig(snapshot, "opaque-handle")
        materialized = config.materialize(Credential(provider="deepseek", secret="temporary-secret"))

        self.assertNotIn("api_key", snapshot["translator"])
        self.assertEqual(materialized["translator"]["api_key"], "temporary-secret")
        self.assertEqual(materialized["translator"]["credential_handle"], "opaque-handle")


if __name__ == "__main__":
    unittest.main()
