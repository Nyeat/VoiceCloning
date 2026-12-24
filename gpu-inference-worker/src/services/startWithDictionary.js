import { inferenceServer } from './inferenceServer.js';
import { syncHotDictionaryOverrides } from './runtimePronunciationDictionary.js';

// The one way to bring the speech engine up. The engine reads its pronunciation
// dictionary only while starting, so every start (boot, voice switch, Start button)
// must sync the shared dictionary first; otherwise a GPU keeps speaking with the
// copy baked into its image. A running engine restarts only when entries changed.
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
