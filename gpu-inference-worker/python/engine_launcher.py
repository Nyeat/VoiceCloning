"""Starts GPT-SoVITS api_v2.py with a pronunciation dictionary that updates live.

GPT-SoVITS reads engdict-hot.rep once, when it starts, so a saved word used to
need an engine restart (about a minute without a voice). Here the English lookup
checks the file before each sentence and reloads it when it changed, so the next
sentence uses the new sounds.

argv: <gpt-sovits root> <tools dir> <GPT_SoVITS dir> <api script> [api args...]
"""

import gzip
import os
import runpy
import sys

# english.py removes these from its table: their dictionary sounds are wrong for
# the abbreviations. A hot reload must not bring them back.
# Medical and general words the engine has no entry for and would guess. Lowest
# priority: the engine's own dictionary and every saved word win over it.
BIG_DICTIONARY = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "pronunciation", "big-dictionary.rep.gz")

SPELLED_OUT = ("ae", "ai", "ar", "ios", "hud", "os")


def read_hot_entries(path):
    """{word: phones} from engdict-hot.rep; comments, blanks and bare words are skipped."""
    entries = {}
    opener = gzip.open if path.endswith(".gz") else open
    with opener(path, "rt", encoding="utf-8") as handle:
        for line in handle:
            parts = line.split()
            if len(parts) > 1 and not parts[0].startswith("#"):
                entries[parts[0].lower()] = parts[1:]
    return entries


class LiveDictionary:
    """Overlays the hot file on the engine's own table, and undoes removed words."""

    def __init__(self, g2p, base, path, spelled_out=SPELLED_OUT, log=print):
        self.g2p = g2p
        self.base = base
        self.path = path
        self.spelled_out = set(spelled_out)
        self.log = log
        self.stamp = None
        self.homographs = dict(g2p.homograph2features)

    def refresh(self):
        try:
            stat = os.stat(self.path)
            stamp = (stat.st_mtime_ns, stat.st_size, stat.st_ino)
            if stamp == self.stamp:
                return False
            entries = read_hot_entries(self.path)
        except OSError as error:
            # Never lose speech over the dictionary: keep the entries already loaded.
            self.log(f"[pronunciation] live dictionary not reloaded: {error}")
            return False
        table = dict(self.base)
        table.update({word: [phones] for word, phones in entries.items() if word not in self.spelled_out})
        self.g2p.cmu = table
        # A word somebody set by hand has one sound: skip the engine's
        # noun/verb guess for it, which would ignore the saved entry.
        self.g2p.homograph2features = {
            word: value for word, value in self.homographs.items() if word not in entries
        }
        self.stamp = stamp
        self.log(f"[pronunciation] live dictionary loaded: {len(entries)} entries")
        return True


def install(english, log=print, big_dictionary=BIG_DICTIONARY):
    """Makes text.english use a LiveDictionary. Returns it."""
    overlay = english.hot_reload_hot
    english.hot_reload_hot = lambda table: table
    try:
        base = english.get_dict()
    finally:
        english.hot_reload_hot = overlay
    try:
        for word, phones in read_hot_entries(big_dictionary).items():
            base.setdefault(word, [phones])
    except OSError as error:
        log(f"[pronunciation] big dictionary not loaded: {error}")
    for word in SPELLED_OUT:
        base.pop(word, None)
    live = LiveDictionary(english._g2p, base, english.CMU_DICT_HOT_PATH, log=log)
    live.refresh()
    lookup = english.g2p

    def g2p(text):
        live.refresh()
        return lookup(text)

    english.g2p = g2p
    return live


def main(argv):
    root, tools, gpt, script, *rest = argv
    for path in (root, tools, gpt):
        sys.path.insert(0, path)
    sys.argv = [script, *rest]
    try:
        from text import english

        install(english, log=lambda message: print(message, flush=True))
    except Exception as error:  # noqa: BLE001 - the engine still works without live updates
        print(f"[pronunciation] live dictionary unavailable: {error}", flush=True)
    runpy.run_path(script, run_name="__main__")


if __name__ == "__main__":
    main(sys.argv[1:])
