import { AsyncLocalStorage } from 'node:async_hooks';

// One owner for the working tree, including background endpoint updates.
const context = new AsyncLocalStorage();
let tail = Promise.resolve();
let waiting = 0;
let active = false;

export class SiteBusyError extends Error {
  constructor() {
    super('A change is still being saved. Please wait for it to finish, then try again.');
    this.code = 'SITE_BUSY';
  }
}

export const mutationBusy = () => active || waiting > 0;

export async function withSiteMutation(action, { wait = true } = {}) {
  if (context.getStore()?.active) return action();
  if (!wait && mutationBusy()) throw new SiteBusyError();
  const previous = tail;
  let release;
  tail = new Promise((resolve) => { release = resolve; });
  waiting += 1;
  await previous;
  waiting -= 1;
  active = true;
  const owner = { active: true };
  try { return await context.run(owner, action); }
  finally { owner.active = false; active = false; release(); }
}
