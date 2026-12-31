import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_LOCKED_WORD, lockedWordOf } from '../shared/locked-word.ts';

const root = path.resolve(import.meta.dirname, '..');

// Values already in the environment win over .env (loadEnvFile never overwrites).
const envFile = path.join(root, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

function env(name: string, fallback: string): string {
  return process.env[name] || fallback;
}

const isOff = (value: string) => ['0', 'false', 'off', 'no'].includes(value.trim().toLowerCase());

/**
 * HEARTH_OLLAMA_PIN_SLOTS, "reply,background", or undefined when empty. Malformed numbers come through as
 * NaN, and the scheduler refuses them at startup with the reason (busy.ts slotPinProblem).
 */
/** HEARTH_OLLAMA_SLOT_IDLE_MINUTES in milliseconds: 10 minutes when empty or not a number of minutes, 0 or more. */
export function slotIdleMs(value: string): number {
  const minutes = value.trim() === '' ? Number.NaN : Number(value);
  return (Number.isFinite(minutes) && minutes >= 0 ? minutes : 10) * 60_000;
}

export function pinSlots(value: string): { reply: number; background: number } | undefined {
  if (!value.trim()) return undefined;
  const [reply = '', background = ''] = value.split(',').map((s) => s.trim());
  const slot = (s: string) => (/^\d+$/.test(s) ? Number(s) : Number.NaN);
  return { reply: slot(reply), background: slot(background) };
}

const numCtx = Number(env('HEARTH_NUM_CTX', '65536'));
const contextBudget = Math.min(Number(env('HEARTH_CONTEXT_BUDGET', '16384')), numCtx);
/** A tier's users setting: admins, everyone, or unset (the default). */
const drawingUsers = (value: string): 'admins' | 'everyone' | undefined => (value === 'everyone' || value === 'admins' ? value : undefined);
/** hearth's own drawing model: Kroma (a Krea 2 turbo fine-tune) and its files, as the server's model-files names them. */
const KROMA_DRAWING = {
  recipe: 'krea2-turbo',
  models: 'diffusion_model=diffusion_models/kroma-v0.3.1-turbo-opd-Q6_K.gguf,llm=text_encoders/Qwen3VL-4B-Instruct-Q8_0.gguf,vae=vae/wan_2.1_vae.safetensors',
};
/**
 * FLUX.3 Image Klein (unsloth's Q8_0 GGUF), which draws and changes pictures: in the catalog beside the others, never a
 * default, so an admin chooses it for a tier or for changes. It shares Kroma's text encoder and klein's VAE.
 */
const FLUX3_DRAWING = {
  recipe: 'flux3-klein',
  models: 'diffusion_model=diffusion_models/flux-3-image-klein-Q8_0.gguf,llm=text_encoders/Qwen3VL-4B-Instruct-Q8_0.gguf,vae=vae/flux2-vae.safetensors',
};

export const config = {
  root,
  host: env('HEARTH_HOST', '127.0.0.1'),
  // Proxies allowed to say who the client is (X-Forwarded-For), as addresses or CIDR ranges. The
  // default trusts only this machine. Behind a Kubernetes ingress, add the pod network
  // ("127.0.0.0/8, ::1/128, 10.42.0.0/16" on k3s), or every client shares one login-throttle bucket.
  trustedProxies: env('HEARTH_TRUSTED_PROXIES', '127.0.0.0/8, ::1/128'),
  port: Number(env('HEARTH_PORT', '8787')),
  origin: env('HEARTH_ORIGIN', 'http://localhost:5180'),
  dbPath: path.resolve(root, env('HEARTH_DB_PATH', './data/hearth.db')),
  // Apply pending migrations on start (the default, fine for one process). A deployment sets 0 and
  // runs `pnpm migrate` as its own step; hearth then only checks the schema version.
  autoMigrate: !isOff(env('HEARTH_AUTO_MIGRATE', '1')),
  ollamaUrl: env('OLLAMA_URL', 'http://127.0.0.1:11434'),
  // Gemma 4 26B-A4B, chosen by the French bench (docs/model-selection.md); this is Unsloth's UD build
  // of it, a local tag made from deploy/ollama/gemma4-26b-a4b-ud-64k.Modelfile (docs/model-scorecard.md).
  model: env('HEARTH_MODEL', 'gemma4-26b-a4b-ud-64k'),
  // Used, with thinking on, when the in-app Think toggle is on. The same model as HEARTH_MODEL keeps
  // one copy in memory; a different one loads a second model.
  thinkingModel: env('HEARTH_MODEL_THINKING', env('HEARTH_MODEL', 'gemma4-26b-a4b-ud-64k')),
  // Reasoning-token caps for the three Think effort levels (shared/think-effort.ts). Medium's 200 kept
  // all of unlimited thinking's grading accuracy on the French bench; High and Max are unmeasured.
  thinkingBudgets: {
    medium: Number(env('HEARTH_THINKING_TOKEN_BUDGET', '200')),
    high: Number(env('HEARTH_THINKING_TOKEN_BUDGET_HIGH', '400')),
    max: Number(env('HEARTH_THINKING_TOKEN_BUDGET_MAX', '800')),
  },
  // The context window Ollama loads the model with. 64k matches the 64k tag agent harnesses use for
  // the same model: Ollama keeps one copy per model file and reloads it for a request at another
  // size, so mismatched sizes evicted each other (5-15 s load, then a cold reread). The window costs
  // memory, not speed: 15.26 GB at 16k, 15.79 at 32k (2 slots, 2026-10-07), about 0.7 GiB more at 64k.
  numCtx,
  // How much of that window hearth fills: history is trimmed to it and the summarizer scales with it
  // (summarize past half, keep a quarter). 16k: long chats fit without trimming, so follow-ups reuse
  // Ollama's cache (~1 s to the first word on a ~7k-token chat, against ~7 s at 8k), while a cold
  // reread stays ~30 s at worst instead of the ~60 s measured for a chat grown to 32k's limit.
  // Never more than numCtx.
  contextBudget,
  // A long chat's earlier words (earlier-words.ts): up to this many tokens of the user's own messages from the part
  // folded into the summary, sent beside it, on top of the budget above (so folding still starts at half of it, and
  // a chat that never folded is unchanged). 4096 kept every word in 16 of the owner's 18 folded chats (2026-12-04).
  // 0 turns it off; never past numCtx.
  earlierWordsTokens: Math.max(0, Math.min(Number(env('HEARTH_EARLIER_WORDS_TOKENS', '4096')) || 0, numCtx - contextBudget)),
  // Requests hearth runs at once. Unpinned, must equal Ollama's OLLAMA_NUM_PARALLEL: more than that and
  // Ollama queues internally, out of the scheduler's sight, so a reply could wait behind background work.
  ollamaSlots: Number(env('HEARTH_OLLAMA_SLOTS', '1')),
  // "reply,background" (e.g. "0,1"): the Ollama slots (llama.cpp's id_slot) replies and background calls
  // are pinned to, so a chat keeps the slot that holds its cache (busy.ts). Needs HEARTH_OLLAMA_SLOTS=2,
  // an Ollama that forwards id_slot (ollama/ollama#20227), and OLLAMA_NUM_PARALLEL above both numbers.
  // Empty: Ollama picks the slot.
  ollamaPinSlots: pinSlots(env('HEARTH_OLLAMA_PIN_SLOTS', '')),
  // Pinned: how long a slot stays its user's after their last reply (busy.ts). Past it, the reply slot is
  // free for whoever is on the background slot. Minutes; 10 by default.
  ollamaSlotIdleMs: slotIdleMs(env('HEARTH_OLLAMA_SLOT_IDLE_MINUTES', '')),
  // The model gateway (server/gateway-main.ts, `pnpm gateway`): where it listens, and the token
  // every caller must send. It refuses to start without a token.
  gatewayHost: env('HEARTH_GATEWAY_HOST', '127.0.0.1'),
  gatewayPort: Number(env('HEARTH_GATEWAY_PORT', '11435')),
  gatewayToken: env('HEARTH_GATEWAY_TOKEN', ''),
  // Set, hearth sends every model call (embeddings too) to the gateway instead of Ollama and leaves
  // scheduling to it; unset (one process), hearth schedules in-process and talks to Ollama directly.
  gatewayUrl: env('HEARTH_GATEWAY_URL', ''),
  // What `node server/index.ts` runs: "all" (the default: the API plus every background job) or
  // "api" (the API, chat titles and image descriptions; memory extraction and summaries are left to
  // the worker, `pnpm worker`). Separate processes need the gateway.
  role: env('HEARTH_ROLE', 'all'),
  // The worker's health endpoints (/healthz, /readyz) for probes; it serves nothing else.
  workerPort: Number(env('HEARTH_WORKER_PORT', '8788')),
  // On SIGTERM, how long open requests (a streaming reply) get to finish before they're cut off.
  // Keep it under the supervisor's limit: Kubernetes kills after 30 s by default.
  shutdownGraceMs: Number(env('HEARTH_SHUTDOWN_GRACE_MS', '25000')),
  // "text" (default): readable lines for a terminal. "json": one JSON object per line, for Loki.
  logFormat: env('HEARTH_LOG_FORMAT', 'text'),
  embedModel: env('HEARTH_EMBED_MODEL', 'embeddinggemma:300m-qat-q8_0'),
  // The translation popup. Small and fast on purpose: about 0.5 s a word against 1.4 s on the chat model.
  wordModel: env('HEARTH_WORD_MODEL', 'gemma4:e2b-it-qat'),
  // Reading replies aloud (README "Listen"): a model Ollama can speak with (/v1/audio/speech, its voices
  // on /api/show). LFM3-Omni is 1.7B, ~3 GB loaded beside the chat model, and speaks ~2x faster than real
  // time. "off" turns reading aloud off.
  speechModel: isOff(env('HEARTH_SPEECH_MODEL', 'lfm3-omni:latest')) ? '' : env('HEARTH_SPEECH_MODEL', 'lfm3-omni:latest'),
  // The voices until a user picks theirs (Memories, About <name>): French sentences are read in the
  // French one, the rest in the English one (a French voice reading English sounds British).
  speechVoices: {
    english: env('HEARTH_SPEECH_VOICE_ENGLISH', 'female-american-english'),
    french: env('HEARTH_SPEECH_VOICE_FRENCH', 'female-french'),
  },
  // Pocket TTS (server/pocket-tts.ts), a second speech engine on the CPU: one `pocket-tts serve` per
  // language, e.g. http://127.0.0.1:8890. Empty: its voices aren't offered for that language.
  pocketTts: {
    english: env('HEARTH_POCKET_TTS_ENGLISH_URL', ''),
    french: env('HEARTH_POCKET_TTS_FRENCH_URL', ''),
  },
  // Drawing pictures (server/drawing.ts): stable-diffusion.cpp's sd-server, e.g. http://192.168.1.20:1234, on a
  // machine with a GPU, started with --model-dir. Empty: the model is never offered draw_picture. Every picture
  // names its recipe and files (ids from the server's /sdcpp/v1/model-files), so another client's model can't
  // be left current under it. The catalog (HEARTH_DRAWING_CATALOG, JSON) lists the models; without it, the
  // configured model (RECIPE/MODELS/STEPS/CFG_SCALE, default Kroma), hearth's Kroma beside any other, and FLUX.3. The
  // card offers two tiers: Fast (default the first model, for FAST_USERS, else USERS) and Hi-Res (default the second,
  // admins only; "off" for none); Change it uses EDIT's model (default Fast's, if it changes pictures; "off" for none)
  // for EDIT_USERS (default Fast's). An admin changes all three in Settings. A model marked `review` (Kroma: its licence
  // asks for review of what's drawn) is admins only whatever its tier allows. The API key: sd-server's
  // --api-key-file, sent as a Bearer token. FALLBACK_URL: a second sd-server (slower, e.g. an integrated GPU) that
  // draws when the first is off or lacks the model; its key is FALLBACK_API_KEY, else the same key.
  drawing: {
    url: env('HEARTH_DRAWING_URL', ''),
    users: env('HEARTH_DRAWING_USERS', 'admins') === 'everyone' ? ('everyone' as const) : ('admins' as const),
    recipe: env('HEARTH_DRAWING_RECIPE', KROMA_DRAWING.recipe),
    models: env('HEARTH_DRAWING_MODELS', KROMA_DRAWING.models),
    steps: Number(env('HEARTH_DRAWING_STEPS', '')) || undefined,
    cfgScale: Number(env('HEARTH_DRAWING_CFG_SCALE', '')) || undefined,
    apiKey: env('HEARTH_DRAWING_API_KEY', '') || undefined,
    fallback: env('HEARTH_DRAWING_FALLBACK_URL', '')
      ? { url: env('HEARTH_DRAWING_FALLBACK_URL', ''), apiKey: env('HEARTH_DRAWING_FALLBACK_API_KEY', '') || undefined }
      : undefined,
    kroma: KROMA_DRAWING,
    flux3: FLUX3_DRAWING,
    catalog: env('HEARTH_DRAWING_CATALOG', ''),
    fast: { model: env('HEARTH_DRAWING_FAST', '') || undefined, users: drawingUsers(env('HEARTH_DRAWING_FAST_USERS', '')) },
    hires: { model: env('HEARTH_DRAWING_HIRES', '') || undefined, users: drawingUsers(env('HEARTH_DRAWING_HIRES_USERS', '')) },
    edit: { model: env('HEARTH_DRAWING_EDIT', '') || undefined, users: drawingUsers(env('HEARTH_DRAWING_EDIT_USERS', '')) },
  },
  // Locked chats (server/locked-chats.ts): mixed into every key that opens them, and never stored in the database, so
  // a copy of it or a backup can't open them. At least 32 characters (`openssl rand -base64 32`); empty: locked chats
  // are off. Keep it as safe as the database's backups: changed or lost, every locked chat is unreadable.
  lockedChatsSecret: env('HEARTH_LOCKED_CHATS_SECRET', '') || undefined,
  memoryIdleMinutes: Number(env('HEARTH_MEMORY_IDLE_MINUTES', '5')),
  systemPromptPath: path.resolve(root, env('HEARTH_SYSTEM_PROMPT', './prompts/system.md')),
  // The name the assistant answers to ({{name}} in the prompt; summaries and memory extraction use
  // it too). The app is still called hearth.
  assistantName: env('HEARTH_ASSISTANT_NAME', 'hearth').trim() || 'hearth',
  // The word that lists locked chats when typed in Search chats (shared/locked-word.ts); `locked` by default.
  lockedChatsWord: lockedWordOf(env('HEARTH_LOCKED_CHATS_WORD', DEFAULT_LOCKED_WORD)),
  // SearXNG behind the web_search tool; the model asks, the user approves each search. Set to
  // "off" to never offer the tool.
  searxngUrl: env('HEARTH_SEARXNG_URL', 'http://127.0.0.1:8888'),
};
