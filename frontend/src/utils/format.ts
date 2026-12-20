/** 统一的字节数格式化（此前 api/import.ts 与 Teacher/common.tsx 各一份且行为不一致）。
 *  fallback：空值显示（导入校验用 ''，表格用 '—'）；mbDecimals：MB 精度。
 *  >=1GB 统一显示 GB（2 位小数）。 */
export function formatBytes(
  bytes?: number | null,
  opts: { fallback?: string; mbDecimals?: 1 | 2 } = {},
): string {
  const { fallback = '—', mbDecimals = 2 } = opts;
  if (bytes == null || Number.isNaN(bytes)) return fallback;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(mbDecimals)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
