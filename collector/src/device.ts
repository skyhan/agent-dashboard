import { hostname } from 'node:os';

/**
 * deviceId 解析。
 *
 * 默认取 hostname（去掉 .local 后缀）。macOS 的 hostname 常带 .local 且可能是
 * 出厂编号，所以清洗后用作默认值。用户可在 config.deviceName 里自定义一个好认的名字
 * （如「公司MBP」），覆盖默认。
 *
 * 沿用中心 config.ts 的 shortHostname 清洗逻辑：过滤非常规字符，全空时回退 'host'。
 */
export function resolveDeviceId(configName?: string): string {
  if (configName && configName.trim()) return configName.trim();
  const raw = hostname().replace(/\.local$/, '').split('.')[0] ?? '';
  const cleaned = raw.replace(/[^A-Za-z0-9-]/g, '').replace(/^-+|-+$/g, '');
  return cleaned || 'host';
}
