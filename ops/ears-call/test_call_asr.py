import unittest
from call_asr import quality


class CallQualityTest(unittest.TestCase):
    def test_mixed_segments_and_missing_scores(self):
        result = quality({"segments": [
            {"text": "杂音", "avg_logprob": -2, "no_speech_prob": 0.9},
            {"text": "嗯"}, {"text": "好", "avg_logprob": float("nan")},
            {"text": "重复", "compression_ratio": 3},
        ]})
        self.assertEqual(("accepted", "嗯好"), (result["status"], result["text"]))

    def test_short_real_speech_and_empty(self):
        for text in ["谢谢", "谢谢大家", "嘻嘻", "嗯", "好"]:
            self.assertEqual(quality({"segments": [{"text": text}]})["text"], text)
        self.assertEqual(quality({"text": ""})["status"], "no_speech")
        self.assertEqual(quality({"segments": [{"text": "重复", "compression_ratio": 2.5}]})["status"], "low_confidence")
