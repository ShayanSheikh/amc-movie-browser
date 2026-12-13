/**
 * The regular poll and the 70mm check share one AMC client and its request spacing,
 * so they run one at a time.
 */
let chain: Promise<unknown> = Promise.resolve();

export function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const p = chain.then(fn, fn);
  chain = p.catch(() => {});
  return p;
}
