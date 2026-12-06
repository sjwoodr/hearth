// How a hearth process reaches the models: Ollama directly with an in-process scheduler (one
// process, the default), or the model gateway, which schedules every process's calls. Shared by
// the api (index.ts) and the worker (worker.ts) so both are wired the same way.
import { createModelChoice } from './active-model.ts';
import { createModelScheduler, describeSlots } from './busy.ts';
import type { DB } from './db.ts';
import { schedulerHooks, watchScheduler } from './metrics.ts';
import { createModelPause, pausable, pausableChat } from './model-pause.ts';
import type { config as appConfig } from './config.ts';
import {
  ollamaEmbed,
  ollamaJson,
  ollamaModelLoaded,
  ollamaSpeech,
  ollamaUnload,
  ollamaVoices,
  type ChatFn,
  type Endpoint,
  type JsonFn,
} from './ollama.ts';

type Config = typeof appConfig;

/** Why this setup can't run, or undefined if it can. `separate` = api or worker in their own process. */
export function modelSetupProblem(config: Config, separate: boolean): string | undefined {
  if (config.gatewayUrl && !config.gatewayToken) {
    return 'HEARTH_GATEWAY_URL is set but HEARTH_GATEWAY_TOKEN is not: the gateway would refuse every call.';
  }
  if (separate && !config.gatewayUrl) {
    return (
      'Running the api and the worker as separate processes needs the model gateway (HEARTH_GATEWAY_URL): ' +
      "without it, background jobs can't see the other process's replies, so they would never yield to them."
    );
  }
  return undefined;
}

/**
 * Which background jobs the main process runs for a role. "all" runs everything; "api" leaves memory
 * extraction and summaries to the worker. Titles and image descriptions always stay with the api
 * (a title goes out on the reply's stream; an undescribed image lives only in that process).
 */
export function backgroundJobs(role: string) {
  const all = role === 'all';
  return { memories: all, summariesAfterReply: all };
}

/**
 * `db` holds the active model (an admin's switch, see active-model.ts): chat, thinking and every
 * background job ask it per call, so a switch reaches every process without a restart. It also holds
 * an admin's pause (model-pause.ts): every model function here refuses while one is in force.
 */
export function connectModels(config: Config, db: DB) {
  // With a gateway it schedules every hearth process's calls; without one, this process schedules its own.
  const endpoint: Endpoint = config.gatewayUrl ? { url: config.gatewayUrl, token: config.gatewayToken } : config.ollamaUrl;
  const scheduler = config.gatewayUrl
    ? undefined
    : createModelScheduler({ slots: config.ollamaSlots, pin: config.ollamaPinSlots, slotIdleMs: config.ollamaSlotIdleMs, ...schedulerHooks });
  if (scheduler) watchScheduler(scheduler);
  const choice = createModelChoice(db, config.model);
  // Checked before the scheduler, so a refused call never takes a slot.
  const pause = createModelPause(db);
  const asBackground = (fn: JsonFn) => pausable(pause, scheduler ? scheduler.background(fn) : fn);
  const model = () => choice.current();
  // A different thinking model (HEARTH_MODEL_THINKING) applies only while the default is active.
  const thinkingModel = () => (choice.isDefault() ? config.thinkingModel : choice.current());
  const unloadOne = ollamaUnload(endpoint);
  return {
    endpoint,
    choice,
    pause,
    model,
    thinkingModel,
    loaded: ollamaModelLoaded(endpoint),
    /** Unloads every model hearth uses (at the start of a pause); returns the names it asked about. */
    async unload(): Promise<string[]> {
      // The default models too: a switch can leave the default loaded beside the one in use.
      const names = [...new Set([model(), thinkingModel(), config.model, config.thinkingModel, config.embedModel, config.wordModel, config.speechModel])].filter(Boolean);
      const results = await Promise.allSettled(names.map((name) => unloadOne(name)));
      results.forEach((r, i) => r.status === 'rejected' && console.error(`model: couldn't unload ${names[i]}:`, r.reason instanceof Error ? r.reason.message : r.reason));
      return names;
    },
    asReply: (fn: ChatFn) => pausableChat(pause, scheduler ? scheduler.chat(fn) : fn),
    // Background sweeps hold off while a reply is active. With a gateway this process can't see other
    // processes' replies, but the gateway preempts for them anyway.
    replyActive: () => scheduler?.replyActive() ?? false,
    json: asBackground(ollamaJson(endpoint, model, config.numCtx)),
    // One word and its sentence, so a small window; the popup uses its own model (config.wordModel).
    // Someone is waiting on it, so it's scheduled like speech: a reply's priority, background slot first.
    wordJson: (() => {
      const lookup = ollamaJson(endpoint, config.wordModel, 4096, 'aside');
      return pausable(pause, scheduler ? scheduler.replyJson(lookup) : lookup);
    })(),
    // Reading aloud, on its own small model; none when HEARTH_SPEECH_MODEL is off. Scheduled as a reply.
    speak: config.speechModel
      ? pausable(pause, scheduler ? scheduler.speech(ollamaSpeech(endpoint, config.speechModel)) : ollamaSpeech(endpoint, config.speechModel))
      : undefined,
    voices: config.speechModel ? ollamaVoices(endpoint, config.speechModel) : undefined,
    // Embeddings go through the gateway too when there is one, so only the gateway reaches Ollama.
    embed: pausable(pause, ollamaEmbed(endpoint, config.embedModel)),
    describe: () =>
      config.gatewayUrl ? `models via the gateway at ${config.gatewayUrl}` : describeSlots(config.ollamaSlots, config.ollamaPinSlots, config.ollamaSlotIdleMs),
  };
}
