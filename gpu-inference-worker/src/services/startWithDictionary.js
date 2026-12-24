import { inferenceServer } from './inferenceServer.js';
import { syncHotDictionaryOverrides } from './runtimePronunciationDictionary.js';

// Bring the engine up on the CURRENT shared dictionary, even if it is already
// running (voice switch, Start button). The engine reads its dictionary only while
// starting, so a running one restarts, but only when entries changed. A fresh launch
// syncs by itself (inferenceServer.beforeLaunch).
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
  const restarted = Boolean(result.changed || result.cacheInvalidated);
  if (restarted && server.isRunning()) {
    log('[pronunciation] restarting inference server so the rebuilt dictionary cache is loaded');
    server.stop();
  }
  const status = await server.start();
  return { ...status, restarted };
}
