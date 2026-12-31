import { afterEach, describe, expect, it, vi } from 'vitest';

// config.ts reads the environment once, on import, so each case stubs it and imports a fresh copy.
// Stubbed values win over .env, which never overwrites what is already set.
async function loadConfig(vars: Record<string, string>) {
  for (const [name, value] of Object.entries(vars)) vi.stubEnv(name, value);
  vi.resetModules();
  return (await import('./config.ts')).config;
}

afterEach(() => vi.unstubAllEnvs());

describe('context window and budget', () => {
  it('keeps the window and the part hearth fills apart', async () => {
    const config = await loadConfig({ HEARTH_NUM_CTX: '32768', HEARTH_CONTEXT_BUDGET: '16384' });
    expect(config.numCtx).toBe(32768);
    expect(config.contextBudget).toBe(16384);
  });

  it('sends up to 4096 tokens of earlier words on top of the budget, 0 turning it off, never past the window', async () => {
    expect((await loadConfig({})).earlierWordsTokens).toBe(4096);
    expect((await loadConfig({ HEARTH_EARLIER_WORDS_TOKENS: '0' })).earlierWordsTokens).toBe(0);
    expect((await loadConfig({ HEARTH_EARLIER_WORDS_TOKENS: '2000' })).earlierWordsTokens).toBe(2000);
    expect((await loadConfig({ HEARTH_NUM_CTX: '18000', HEARTH_CONTEXT_BUDGET: '16384' })).earlierWordsTokens).toBe(18000 - 16384);
    expect((await loadConfig({ HEARTH_EARLIER_WORDS_TOKENS: 'lots' })).earlierWordsTokens).toBe(0);
  });

  it('never lets the budget exceed the window', async () => {
    const config = await loadConfig({ HEARTH_NUM_CTX: '8192', HEARTH_CONTEXT_BUDGET: '16384' });
    expect(config.contextBudget).toBe(8192);
  });
});

describe('the assistant name', () => {
  it('defaults to hearth, also when set blank', async () => {
    expect((await loadConfig({ HEARTH_ASSISTANT_NAME: '' })).assistantName).toBe('hearth');
    expect((await loadConfig({ HEARTH_ASSISTANT_NAME: '   ' })).assistantName).toBe('hearth');
  });

  it('takes HEARTH_ASSISTANT_NAME, trimmed', async () => {
    expect((await loadConfig({ HEARTH_ASSISTANT_NAME: ' Gemma ' })).assistantName).toBe('Gemma');
    // The word that lists locked chats: `locked` unless set, trimmed and lowercased, never empty or overlong.
    expect((await loadConfig({})).lockedChatsWord).toBe('locked');
    expect((await loadConfig({ HEARTH_LOCKED_CHATS_WORD: ' Vault ' })).lockedChatsWord).toBe('vault');
    expect((await loadConfig({ HEARTH_LOCKED_CHATS_WORD: '  ' })).lockedChatsWord).toBe('locked');
    expect((await loadConfig({ HEARTH_LOCKED_CHATS_WORD: 'x'.repeat(41) })).lockedChatsWord).toBe('locked');
  });
});
