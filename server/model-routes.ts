// The admin's model switch: list the chat models Ollama has, switch every user to one, or go back to
// the default; and the admin's pause on every model call. Admin only (users.role, granted by the admin
// console); see active-model.ts and model-pause.ts.
import type { Context, Hono, Next } from 'hono';
import type { ChatDeps } from './chat.ts';
import { MAX_PAUSE_MINUTES } from './model-pause.ts';
import type { SessionUser } from './sessions.ts';

type Env = { Variables: { user: SessionUser } };

/** 403 for anyone who isn't an admin. */
export async function requireAdmin(c: Context<Env>, next: Next) {
  if (c.get('user').role !== 'admin') return c.json({ error: 'Only an admin can do that.' }, 403);
  await next();
}

export function registerModelRoutes(api: Hono<Env>, deps: Pick<ChatDeps, 'modelChoice' | 'modelCatalog' | 'modelPause'>): void {
  const { modelChoice: choice, modelCatalog: catalog, modelPause: pause } = deps;

  api.get('/models', requireAdmin, async (c) => {
    if (!choice || !catalog) return c.json({ error: 'Model switching is not available here.' }, 404);
    try {
      return c.json({ active: choice.info(), models: await catalog.list(), pause: pause?.current() ?? null });
    } catch (err) {
      return c.json({ error: `Couldn't list Ollama's models: ${err instanceof Error ? err.message : err}` }, 502);
    }
  });

  api.put('/model', requireAdmin, async (c) => {
    if (!choice || !catalog) return c.json({ error: 'Model switching is not available here.' }, 404);
    const body = await c.req.json().catch(() => null);
    const name = typeof body?.model === 'string' ? body.model.trim() : '';
    let models;
    try {
      models = await catalog.list();
    } catch (err) {
      return c.json({ error: `Couldn't list Ollama's models: ${err instanceof Error ? err.message : err}` }, 502);
    }
    // Only a chat model Ollama actually has: never an embedding model, never an arbitrary name. Another
    // tag of the same weights counts as that model, stored under its main name.
    const found = models.find((m) => m.name === name || m.aliases?.includes(name));
    if (!found) return c.json({ error: `"${name}" isn't one of Ollama's chat models.` }, 400);
    choice.set(found.name, c.get('user').username);
    console.log(`model: ${c.get('user').username} switched everyone to ${found.name}`);
    return c.json({ active: choice.info() });
  });

  api.delete('/model', requireAdmin, (c) => {
    if (!choice) return c.json({ error: 'Model switching is not available here.' }, 404);
    choice.reset();
    console.log(`model: ${c.get('user').username} switched back to the default`);
    return c.json({ active: choice.info() });
  });

  // Pauses every model call for `minutes` (replacing a pause in force); the api unloads hearth's models.
  api.put('/model/pause', requireAdmin, async (c) => {
    if (!pause) return c.json({ error: 'Pausing is not available here.' }, 404);
    const body = await c.req.json().catch(() => null);
    const minutes = body?.minutes;
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_PAUSE_MINUTES) {
      return c.json({ error: `minutes must be a whole number from 1 to ${MAX_PAUSE_MINUTES}.` }, 400);
    }
    const started = pause.start(minutes, c.get('user').username);
    console.log(`model: ${c.get('user').username} paused every model call until ${started.until}`);
    return c.json({ pause: started });
  });

  api.delete('/model/pause', requireAdmin, (c) => {
    if (!pause) return c.json({ error: 'Pausing is not available here.' }, 404);
    pause.end();
    console.log(`model: ${c.get('user').username} ended the pause`);
    return c.json({ pause: null });
  });
}
