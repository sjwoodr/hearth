import fs from 'node:fs';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { getConnInfo } from '@hono/node-server/conninfo';
import { serveStatic } from '@hono/node-server/serve-static';
import { createApp } from './app.ts';
import { parseTrustedProxies, resolveClientIp } from './client-ip.ts';
import { config } from './config.ts';
import { setLogFormat } from './logging.ts';
import { startMetrics, watchOllama, zeroCounters } from './metrics.ts';
import { openDbOrExit } from './db.ts';
import { startMemorySweeper } from './extract.ts';
import { probeModels } from './health.ts';
import { makeImageDescriber } from './images.ts';
import { memoryContext } from './memories.ts';
import { backgroundJobs, connectModels, modelSetupProblem } from './models.ts';
import { startModelReverter } from './active-model.ts';
import { startPauseUnloader } from './model-pause.ts';
import { ollamaChat, ollamaModels, ollamaThinkingChat } from './ollama.ts';
import { createSummarizer } from './summarize.ts';
import { createLockedSummarizer, lockedStore } from './locked-chats.ts';
import { createLockedMemoryReader } from './locked-memories.ts';
import { MIN_SECRET_CHARS } from './locked-crypto.ts';
import { lookBackForPrompt, startLookbackIndexer } from './lookback.ts';
import { readSystemPrompt } from './system-prompt.ts';
import { makeTitler } from './titles.ts';
import { cachedVoices } from './speech.ts';
import { pocketTts } from './pocket-tts.ts';
import { drawingService } from './drawing.ts';
import { makeWordLookup } from './word-lookup.ts';
import { startRetitleSweeper, writeTitle } from './retitle.ts';
import { closeGracefully } from './shutdown.ts';
import { searxngSearch } from './web-search.ts';
import { MEMORY_BUDGET_TOKENS } from '../shared/memory-budget.ts';

setLogFormat(config.logFormat, 'hearth');
startMetrics('hearth');
zeroCounters();
// Through a gateway, the gateway reports Ollama; on its own, hearth does.
if (!config.gatewayUrl) watchOllama(probeModels(config.ollamaUrl, false));

if (config.role !== 'all' && config.role !== 'api') {
  console.error(`HEARTH_ROLE must be "all" or "api" (the worker is \`pnpm worker\`), not "${config.role}".`);
  process.exit(1);
}
const jobs = backgroundJobs(config.role);
const problem = modelSetupProblem(config, config.role === 'api');
if (problem) {
  console.error(problem);
  process.exit(1);
}

let trustedProxies;
try {
  trustedProxies = parseTrustedProxies(config.trustedProxies);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}

const db = openDbOrExit(config.dbPath, { autoMigrate: config.autoMigrate });
const webSearch = config.searxngUrl === 'off' ? undefined : searxngSearch(config.searxngUrl);
// Every chat-model call goes through a scheduler: replies go first, background work yields.
const models = connectModels(config, db);
const { embed, json } = models;
// Reading aloud's second engine, on the CPU: no Ollama slot, so it doesn't go through the gateway.
const pocket = pocketTts(config.pocketTts);
// Drawing pictures, on another machine's GPU (drawing.ts): no Ollama slot either.
const drawing = drawingService(config.drawing, { db });
// Locked chats (locked-chats.ts): off without a server secret, or with one too short to trust.
const lockedSecret = config.lockedChatsSecret && config.lockedChatsSecret.length >= MIN_SECRET_CHARS ? config.lockedChatsSecret : undefined;
if (config.lockedChatsSecret && !lockedSecret) console.error(`locked chats: HEARTH_LOCKED_CHATS_SECRET must be at least ${MIN_SECRET_CHARS} characters; locked chats are off`);
const locked = lockedStore(db, lockedSecret);

const app = createApp({
  db,
  origin: config.origin,
  clientIp: (c) => resolveClientIp(getConnInfo(c).remote.address, c.req.header('x-forwarded-for'), trustedProxies),
  chat: models.asReply(ollamaChat(models.endpoint, models.model, config.numCtx)),
  thinkingChat: models.asReply(ollamaThinkingChat(models.endpoint, models.thinkingModel, config.numCtx, config.thinkingBudgets.medium)),
  // Read per request, so edits to the prompt file apply without a restart.
  // Each user's assistant may have its own name (persona.ts); the setting is the default.
  systemPrompt: (name) => readSystemPrompt(config.systemPromptPath, name),
  assistantName: config.assistantName,
  lockedWord: config.lockedChatsWord,
  contextBudget: config.contextBudget,
  earlierWordsTokens: config.earlierWordsTokens,
  // Up to ~800 tokens of memories per message, out of the context window (shared with the Memories page).
  // In a locked chat, their locked memories too (locked-memories.ts), ranked with the rest.
  memoryContext: (user, message, lockedFacts) => memoryContext(db, user, message, embed, MEMORY_BUDGET_TOKENS, undefined, undefined, lockedFacts),
  // A long chat's earlier exchanges that match the message, from the part folded into its summary.
  lookBack: (user, conversationId, message) => lookBackForPrompt(db, user, conversationId, message, embed, config.assistantName),
  // Each Think effort's reasoning cap; the reply asks for one per request.
  thinkingBudgets: config.thinkingBudgets,
  titleFor: makeTitler(json),
  suggestTitle: (said, signal, avoid) => writeTitle(json, said, signal, avoid),
  lookupWord: makeWordLookup(models.wordJson),
  speech:
    (models.speak && models.voices) || pocket
      ? {
          speak: models.speak,
          voices: models.voices ? cachedVoices(models.voices) : async () => undefined,
          defaultVoices: config.speechVoices,
          pocket,
        }
      : undefined,
  describeImages: makeImageDescriber(json),
  // With HEARTH_ROLE=api the worker finds long chats itself (createSummarySweep).
  afterReply: jobs.summariesAfterReply ? createSummarizer(db, json, config.contextBudget, config.assistantName) : undefined,
  webSearch,
  drawing,
  locked,
  // Always here in the api, whatever the role: only the request that brings the key can fold a locked chat.
  lockedSummaries: createLockedSummarizer(db, locked, json, config.contextBudget, config.assistantName),
  // The same for locked memories, a couple of minutes after a reply, on the same terms as the memory sweep.
  lockedMemories: createLockedMemoryReader(db, locked, json, embed, {
    assistant: config.assistantName,
    paused: () => models.replyActive() || !models.choice.isDefault() || models.pause.active(),
  }),
  embed,
  checkModels: probeModels(config.gatewayUrl || config.ollamaUrl, !!config.gatewayUrl),
  // Says "loading the model" when Ollama has unloaded it (asked alongside each reply).
  modelLoaded: (think) => models.loaded(think ? models.thinkingModel() : models.model()),
  modelChoice: models.choice,
  modelCatalog: ollamaModels(models.endpoint, { prefer: config.model }),
  modelPause: models.pause,
});
// Memory extraction waits while an admin's switch is active (a weaker model can merge or invent
// memories) and while an admin's pause is (model-pause.ts). It catches up afterwards.
const stopMemories = jobs.memories
  ? startMemorySweeper(db, json, embed, config.memoryIdleMinutes, {
      paused: () => models.replyActive() || !models.choice.isDefault() || models.pause.active(),
      assistant: config.assistantName,
    })
  : undefined;
// Chats that moved on from their first title get a new one, on the same terms as extraction.
const stopRetitles = jobs.memories
  ? startRetitleSweeper(db, json, config.memoryIdleMinutes, {
      paused: () => models.replyActive() || !models.choice.isDefault() || models.pause.active(),
    })
  : undefined;
// Whoever extracts memories also reverts an idle switch (with HEARTH_ROLE=api that's the worker).
const stopReverter = jobs.memories ? startModelReverter(models.choice, models.loaded) : undefined;
// Whoever folds summaries also indexes what they fold, for look-back (with HEARTH_ROLE=api, the worker).
const stopLookback = jobs.summariesAfterReply ? startLookbackIndexer(db, embed) : undefined;
// The api (there is always one) unloads hearth's models when a pause starts, from the page or the console.
const stopPauseUnloader = startPauseUnloader(models.pause, models.unload);

// Built front end (pnpm build). In development, Vite serves it and proxies /api here.
app.all('/api/*', (c) => c.json({ error: 'Not found.' }, 404));
const clientDir = path.relative(process.cwd(), path.join(config.root, 'dist/client'));
app.use('/*', serveStatic({ root: clientDir }));
app.get('*', serveStatic({ path: path.join(clientDir, 'index.html') }));

const server = serve({ fetch: app.fetch, hostname: config.host, port: config.port }, (info) => {
  console.log(
    `hearth listening on http://${info.address}:${info.port} (origin ${config.origin}, model ${config.model}, ` +
      `thinking ${config.thinkingModel} ≤${Object.values(config.thinkingBudgets).join('/')} tokens, ` +
      `web search ${webSearch ? `${config.searxngUrl}, each search approved by the user` : 'off'}, ` +
      `reading aloud ${config.speechModel ? `${config.speechModel} (default voices ${config.speechVoices.english}, ${config.speechVoices.french})` : 'off'}` +
      `${pocket ? ` + Pocket TTS for ${pocket.languages.join(' and ')}` : ''}, ` +
      `drawing ${drawing ? `${config.drawing.url}${config.drawing.fallback ? `, backup ${config.drawing.fallback.url}` : ''} (Fast ${drawing.tiers().fast.model} for ${drawing.tiers().fast.users}, Hi-Res ${drawing.tiers().hires.model ?? 'off'} for ${drawing.tiers().hires.users}${config.drawing.apiKey ? '; with a key' : ''}), each picture approved by the user` : 'off'}, ` +
      `locked chats ${locked.enabled ? 'on' : 'off'}, ` +
      `${models.describe()}${jobs.memories ? '' : ', api only: the worker extracts memories and summarizes (locked chats fold here)'})`,
  );
});
closeGracefully(server, {
  name: 'hearth',
  graceMs: config.shutdownGraceMs,
  beforeClose: () => {
    stopMemories?.();
    stopRetitles?.();
    stopReverter?.();
    stopLookback?.();
    stopPauseUnloader();
  },
  cleanup: () => void db.close(),
});
