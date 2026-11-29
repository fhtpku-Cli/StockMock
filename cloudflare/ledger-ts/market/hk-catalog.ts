import { Inflate } from "fflate";
import { SaxesParser } from "saxes";
import { MarketDataError } from "./rules";

const ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const shared = "xl/sharedStrings.xml",
  sheet = "xl/worksheets/sheet1.xml";
const limit = 30_000_000;
function fail(detail = "港股官方清单不可解析"): never {
  throw new MarketDataError("invalid_hk_catalog", detail);
}
const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
  let c = i;
  for (let b = 0; b < 8; b++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
interface Member {
  size: number;
  crc: number;
  method: number;
  bytes: Uint8Array;
}
/** 从中央目录定位两份 XML；仅读取归档内存，解压同时核对实际字节数和 CRC。 */
function members(raw: Uint8Array) {
  if (raw.length > 2_000_000) fail("清单压缩包超出上限");
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength),
    u16 = (n: number) => view.getUint16(n, true),
    u32 = (n: number) => view.getUint32(n, true);
  let end = raw.length - 22;
  while (
    end >= Math.max(0, raw.length - 65557) &&
    (u32(end) !== 0x06054b50 || end + 22 + u16(end + 20) !== raw.length)
  )
    end--;
  if (end < 0 || u32(end) !== 0x06054b50 || u16(end + 4) !== 0 || u16(end + 6) !== 0) fail();
  const count = u16(end + 10),
    start = u32(end + 16);
  if (start + u32(end + 12) > end) fail();
  const result = new Map<string, Member>();
  let offset = start,
    total = 0;
  for (let i = 0; i < count; i++) {
    if (u32(offset) !== 0x02014b50) fail();
    const method = u16(offset + 10),
      crc = u32(offset + 16),
      packed = u32(offset + 20),
      size = u32(offset + 24),
      length = u16(offset + 28),
      local = u32(offset + 42);
    const name = new TextDecoder().decode(raw.subarray(offset + 46, offset + 46 + length));
    offset += 46 + length + u16(offset + 30) + u16(offset + 32);
    if (name !== shared && name !== sheet) continue;
    if (
      result.has(name) ||
      u32(local) !== 0x04034b50 ||
      u16(local + 6) & 1 ||
      ![0, 8].includes(method) ||
      u16(local + 8) !== method
    )
      fail();
    total += size;
    if (total > limit) fail("清单解压总量超出上限");
    const from = local + 30 + u16(local + 26) + u16(local + 28);
    if (
      from + packed > start ||
      new TextDecoder().decode(raw.subarray(local + 30, local + 30 + u16(local + 26))) !== name
    )
      fail();
    result.set(name, { size, method, crc, bytes: raw.subarray(from, from + packed) });
  }
  if (result.size !== 2) fail();
  return result;
}
function xml(member: Member, parser: SaxesParser<{ xmlns: true }>) {
  let size = 0,
    crc = 0xffffffff,
    tail = "";
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const receive = (bytes: Uint8Array) => {
    size += bytes.byteLength;
    if (size > member.size || size > limit) fail("清单解压超出上限");
    for (const b of bytes) crc = crcTable[(crc ^ b) & 255] ^ (crc >>> 8);
    const text = decoder.decode(bytes, { stream: true });
    if ((tail + text).includes("<!") || text.includes("\0")) fail("清单含不允许的 XML 声明");
    tail = text.at(-1) ?? tail;
    parser.write(text);
  };
  if (member.method === 0) receive(member.bytes);
  else {
    const inflater = new Inflate(receive);
    for (let i = 0; i < member.bytes.length; i += 4096)
      inflater.push(member.bytes.subarray(i, i + 4096), i + 4096 >= member.bytes.length);
  }
  parser.write(decoder.decode()).close();
  if (size !== member.size || (crc ^ 0xffffffff) >>> 0 !== member.crc) fail();
}
export function hkCategories(raw: Uint8Array): Map<string, "stock" | "ETF"> {
  try {
    const files = members(raw),
      strings: string[] = [];
    const sp = new SaxesParser({ xmlns: true });
    let text: string | null = null;
    sp.on("opentag", (tag) => {
      if (tag.uri === ns && tag.local === "si") text = "";
    });
    sp.on("text", (value) => {
      if (text !== null) text += value;
    });
    sp.on("closetag", (tag) => {
      if (tag.uri === ns && tag.local === "si" && text !== null) {
        strings.push(text);
        text = null;
      }
    });
    xml(files.get(shared)!, sp);
    const wp = new SaxesParser({ xmlns: true }),
      result = new Map<string, "stock" | "ETF">();
    let header = false,
      cells: Record<string, string> = {},
      col = "",
      sharedCell = false,
      value: string | null = null;
    wp.on("opentag", (tag) => {
      if (tag.uri !== ns) return;
      if (tag.local === "row") cells = {};
      if (tag.local === "c") {
        col = (tag.attributes.r?.value ?? "").replace(/\d+$/, "");
        sharedCell = tag.attributes.t?.value === "s";
      }
      if (tag.local === "v") value = "";
    });
    wp.on("text", (part) => {
      if (value !== null) value += part;
    });
    wp.on("closetag", (tag) => {
      if (tag.uri !== ns) return;
      if (tag.local === "v" && value !== null) {
        if (value && col) {
          if (sharedCell && (!/^\d+$/.test(value) || Number(value) >= strings.length)) fail();
          cells[col] = sharedCell ? strings[Number(value)] : value;
        }
        value = null;
      }
      if (tag.local === "row") {
        if (cells.A === "Stock Code")
          header = cells.C === "Category" && cells.D === "Sub-Category" && cells.Q === "Trading Currency";
        if (!header || !/^\d+$/.test(cells.A ?? "") || cells.Q !== "HKD") return;
        const code = cells.A.padStart(5, "0");
        if (cells.C === "Equity" && cells.D?.startsWith("Equity Securities")) result.set(code, "stock");
        else if (cells.C === "Exchange Traded Products" && cells.D === "Exchange Traded Funds")
          result.set(code, "ETF");
      }
    });
    xml(files.get(sheet)!, wp);
    if (!header || !result.size) fail("官方清单字段或类别已改变");
    return result;
  } catch (e) {
    if (e instanceof MarketDataError) throw e;
    return fail();
  }
}
