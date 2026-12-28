import gzip
import os
import tempfile
import types
import unittest

from engine_launcher import install, read_hot_entries


class FakeG2p:
    def __init__(self, cmu):
        self.cmu = cmu
        self.homograph2features = {"wound": (["W", "UW1", "N", "D"], ["W", "AW1", "N", "D"], "N")}


def fake_english(path):
    module = types.SimpleNamespace(CMU_DICT_HOT_PATH=path)
    base = {"heart": [["HH", "AA1", "R", "T"]], "ai": [["AY1"]]}
    module.hot_reload_hot = lambda table: {**table, "stale": [["S"]]}
    module.get_dict = lambda: module.hot_reload_hot(dict(base))
    module._g2p = FakeG2p(module.get_dict())
    module.g2p = lambda text: [module._g2p.cmu.get(word, [["?"]])[0] for word in text.split()]
    return module


class LiveDictionaryTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.path = os.path.join(self.dir.name, "engdict-hot.rep")

    def tearDown(self):
        self.dir.cleanup()

    def write(self, text):
        temp = self.path + ".tmp"
        with open(temp, "w", encoding="utf-8") as handle:
            handle.write(text)
        os.replace(temp, self.path)

    def test_a_saved_changed_and_removed_word_reach_the_next_sentence(self):
        self.write("# BEGIN\nATRIAL EY1 T\n\n")
        english = fake_english(self.path)
        install(english, log=lambda _message: None, big_dictionary=os.devnull)
        self.assertEqual(english.g2p("atrial heart"), [["EY1", "T"], ["HH", "AA1", "R", "T"]])
        self.write("ATRIAL EY1 T R IY0 AH0 L\nHEART HH AA1\n")
        self.assertEqual(english.g2p("atrial heart"), [["EY1", "T", "R", "IY0", "AH0", "L"], ["HH", "AA1"]])
        self.write("OTHER AH1\n")
        self.assertEqual(english.g2p("atrial heart"), [["?"], ["HH", "AA1", "R", "T"]])
        self.assertNotIn("stale", english._g2p.cmu)

    def test_the_big_dictionary_only_fills_gaps(self):
        big = os.path.join(self.dir.name, "big.rep.gz")
        with gzip.open(big, "wt", encoding="utf-8") as handle:
            handle.write("HEART WRONG\nPLEURITIC P L UH0 R IH1 T IH0 K\nATRIAL WRONG\n")
        self.write("ATRIAL EY1 T\n")
        english = fake_english(self.path)
        install(english, log=lambda _message: None, big_dictionary=big)
        self.assertEqual(
            english.g2p("atrial heart pleuritic"),
            [["EY1", "T"], ["HH", "AA1", "R", "T"], ["P", "L", "UH0", "R", "IH1", "T", "IH0", "K"]],
        )

    def test_a_saved_word_beats_the_noun_or_verb_guess(self):
        self.write("OTHER AH1\n")
        english = fake_english(self.path)
        live = install(english, log=lambda _message: None, big_dictionary=os.devnull)
        self.assertIn("wound", english._g2p.homograph2features)
        self.write("WOUND W UW1 N D\n")
        live.refresh()
        self.assertNotIn("wound", english._g2p.homograph2features)

    def test_a_missing_file_keeps_the_loaded_entries(self):
        self.write("ATRIAL EY1 T\n")
        english = fake_english(self.path)
        install(english, log=lambda _message: None, big_dictionary=os.devnull)
        os.remove(self.path)
        self.assertEqual(english.g2p("atrial"), [["EY1", "T"]])

    def test_spelled_out_abbreviations_stay_out(self):
        self.write("AI AY1\nBARE\n")
        english = fake_english(self.path)
        install(english, log=lambda _message: None, big_dictionary=os.devnull)
        self.assertNotIn("ai", english._g2p.cmu)
        self.assertNotIn("bare", read_hot_entries(self.path))


if __name__ == "__main__":
    unittest.main()
