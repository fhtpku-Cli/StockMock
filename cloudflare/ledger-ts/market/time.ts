/** Pydantic 的 UTC JSON 格式使用整秒或六位小数；传入既有时刻时保留微秒。 */
export function utc(value: number | string): string {
  const timestamp = typeof value === "number" ? value : Date.parse(value);
  const iso = new Date(timestamp).toISOString();
  const extra = typeof value === "string" ? (/\.(\d+)/.exec(value)?.[1] ?? "").slice(3, 6) : "";
  const fraction = iso.slice(20, 23) + extra.padEnd(3, "0");
  return iso.slice(0, 19) + (fraction === "000000" ? "" : "." + fraction) + "Z";
}
