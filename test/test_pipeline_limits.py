from __future__ import annotations

import unittest

from server.pipeline import PipelinePolicy
from server.pipeline_limits import derive_pipeline_limits, load_spec


class PipelineLimitSpecTests(unittest.TestCase):
    def test_json_spec_is_the_numeric_source(self) -> None:
        spec = load_spec()
        self.assertGreaterEqual(spec.max_concurrency, spec.default_concurrency)
        derived = derive_pipeline_limits({"vram_profile": "auto", "concurrency": spec.default_concurrency})
        self.assertEqual(derived.concurrency, spec.default_concurrency)
        self.assertEqual(derived.batch_size, spec.default_batch_size)
        # Pages are let in by memory; the count only bounds the queues, whatever the translation concurrency.
        self.assertEqual(derived.in_flight, spec.max_in_flight)
        self.assertEqual(derive_pipeline_limits({"concurrency": 1}).in_flight, spec.max_in_flight)

    def test_policy_snapshot_is_derived_from_the_spec(self) -> None:
        spec = load_spec()
        high = PipelinePolicy.from_payload({"vram_profile": "high", "concurrency": spec.default_concurrency, "batch_size": 5, "worker_concurrency": 3})
        self.assertEqual(high.max_concurrency, spec.default_concurrency)
        self.assertEqual((high.in_flight, high.batch_size), (spec.max_in_flight, 5))
        low = PipelinePolicy.from_payload({"vram_profile": "low", "concurrency": spec.max_concurrency})
        self.assertEqual((low.max_concurrency, low.batch_size, low.in_flight), (spec.min_value, spec.min_value, spec.min_value))


if __name__ == "__main__":
    unittest.main()
