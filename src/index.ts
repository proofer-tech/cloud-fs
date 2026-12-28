// Vercel looks for a Hono entry at src/index.ts and needs it to import hono.
import type { Hono } from 'hono';
import app from './server/index.js';

export default app satisfies Hono;
