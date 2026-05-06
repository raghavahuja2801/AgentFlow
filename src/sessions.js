import { systemPrompt } from './config.js';

const store = new Map();

export function create(sessionId) {
  const session = {
    messages: [{ role: 'system', content: systemPrompt }],
  };
  store.set(sessionId, session);
  return session;
}

export function get(sessionId) {
  return store.get(sessionId);
}

export function remove(sessionId) {
  store.delete(sessionId);
}
