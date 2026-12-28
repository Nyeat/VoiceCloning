import { inferenceServer } from './inferenceServer.js';
import { syncHotDictionaryOverrides } from './runtimePronunciationDictionary.js';

// Bring the engine up on the CURRENT shared dictionary, even if it is already
// running (voice switch, Start button). A running engine picks the new entries up
// by itself before its next sentence (python/engine_launcher.py), so nothing
// restarts. A fresh launch syncs by itself too (inferenceServer.beforeLaunch).
export async function startWithDictionary({ pronunciationVoice } = {}, {
  server = inferenceServer,
  sync = syncHotDictionaryOverrides,
  log = console.log,
} = {}) {
  let result = {};
  try {
    result = await sync(pronunciationVoice === undefined ? {} : { pronunciationVoice });
  } catch (error) {
    // Speaking with yesterday's dictionary beats not speaking at all.
    log(`[pronunciation] dictionary sync failed, starting with the current one: ${error.message}`);
  }
  const status = await server.start();
  return { ...status, restarted: false, dictionaryChanged: Boolean(result.changed) };
}
