/** 在途请求去重：同一数据的并发重复 GET（如 Context 与页面同拍各拉一次）共享同一 Promise。
 *  仅合并"正在进行"的相同请求；请求结束即清除，后续调用照常发起（不影响轮询/刷新）。 */
const inflight = new Map<string, Promise<unknown>>();

export function dedupRequest<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const hit = inflight.get(key);
  if (hit) return hit as Promise<T>;
  const p = fn().finally(() => { inflight.delete(key); });
  inflight.set(key, p);
  return p;
}
