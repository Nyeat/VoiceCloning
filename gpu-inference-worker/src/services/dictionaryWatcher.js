import {
  getActivePronunciationVoice,
  pronunciationSignature,
  syncHotDictionaryOverrides,
  voiceNameFromModelRef,
} from './runtimePronunciationDictionary.js';
import { inferenceServer } from './inferenceServer.js';

// Keeps every GPU on the latest pronunciations without a restart: a word saved on
// any site reaches the next sentence within one check. A check is one or two S3
// listings; the dictionary itself is downloaded only when something changed.
export const DICTIONARY_CHECK_MS = 5_000;

/** The voice whose own words belong on this GPU: the one whose weights are loaded. */
export function loadedVoiceName(server = inferenceServer) {
  const { gptPath, sovitsPath } = server.getLoadedWeights();
  // Cached weights carry a content hash: "<voice>-e15-7cfeb8d7977e.ckpt".
  const strip = (ref) => String(ref || '').replace(/-[0-9a-f]{12}(?=\.(?:ckpt|pth)$)/u, '');
  return voiceNameFromModelRef(strip(gptPath)) || voiceNameFromModelRef(strip(sovitsPath));
}

export function createDictionaryWatcher({
  signature = pronunciationSignature,
  sync = syncHotDictionaryOverrides,
  voiceName = () => loadedVoiceName() || getActivePronunciationVoice(),
  log = console.log,
} = {}) {
  let seen = null;
  let running = null;
  let failing = false;

  async function check() {
    const voice = voiceName();
    if (await signature({ voice }) === seen) return false;
    await sync({ pronunciationVoice: voice });
    // Read again: the sync itself touches the engine's file.
    seen = await signature({ voice });
    return true;
  }

  return {
    // One check at a time; a slow S3 answer never stacks up more of them.
    check() {
      running ??= check()
        .then((changed) => { failing = false; return changed; })
        .catch((error) => {
          if (!failing) log(`[pronunciation] could not check for new words, keeping the current ones: ${error.message}`);
          failing = true;
          return false;
        })
        .finally(() => { running = null; });
      return running;
    },
    start(intervalMs = DICTIONARY_CHECK_MS) {
      const timer = setInterval(() => this.check(), intervalMs);
      timer.unref?.();
      this.check();
      return () => clearInterval(timer);
    },
  };
}

export const dictionaryWatcher = createDictionaryWatcher();
