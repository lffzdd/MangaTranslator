from __future__ import annotations

import unittest

from server.pipeline import PipelinePolicy
from server.pipeline_limits import derive_pipeline_limits, load_spec


class PipelineLimitSpecTests(unittest.TestCase):
    def test_json_spec_is_the_numeric_source(self) -> None:
        spec = load_spec()
        self.assertGreaterEqual(spec.max_concurrency, spec.default_concurrency)
        self.assertGreaterEqual(spec.max_in_flight, spec.default_concurrency * spec.in_flight_factor)
        derived = derive_pipeline_limits({"vram_profile": "auto", "concurrency": spec.default_concurrency})
        self.assertEqual(derived.concurrency, spec.default_concurrency)
        self.assertEqual(derived.batch_size, spec.default_batch_size)
        self.assertEqual(derived.in_flight, spec.default_concurrency * spec.in_flight_factor)

    def test_policy_snapshot_is_derived_from_the_spec(self) -> None:
        spec = load_spec()
        high = PipelinePolicy.from_payload({"vram_profile": "high", "concurrency": spec.default_concurrency, "batch_size": 5, "worker_concurrency": 3})
        self.assertEqual(high.max_concurrency, spec.default_concurrency)
        self.assertEqual(high.in_flight, spec.default_concurrency * spec.in_flight_factor)
        low = PipelinePolicy.from_payload({"vram_profile": "low", "concurrency": spec.max_concurrency})
        self.assertEqual((low.max_concurrency, low.batch_size, low.in_flight), (spec.min_value, spec.min_value, spec.min_value))


if __name__ == "__main__":
    unittest.main()
