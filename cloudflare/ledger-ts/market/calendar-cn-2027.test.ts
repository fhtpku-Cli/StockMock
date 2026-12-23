import { expect, test } from "bun:test";
import { isOpen, window } from "./calendar";

const cn = { market: "CN" } as const;
const closures = [
  ["01-01", "01-03", "01-04"],
  ["02-05", "02-13", "02-15"],
  ["04-03", "04-05", "04-06"],
  ["05-01", "05-05", "05-06"],
  ["06-09", "06-09", "06-10"],
  ["09-15", "09-15", "09-16"],
  ["10-01", "10-07", "10-08"],
] as const;

test("沪深 2027 年逐日开休市及连续交易时段符合交易所安排", () => {
  for (let offset = 0; offset < 365; offset++) {
    const date = new Date(Date.UTC(2027, 0, 1 + offset));
    const day = date.toISOString().slice(0, 10);
    const md = day.slice(5);
    const holiday = closures.some(([first, last]) => first <= md && md <= last);
    const trading = !holiday && date.getUTCDay() !== 0 && date.getUTCDay() !== 6;
    for (const time of ["09:30", "11:29", "13:00", "14:56"]) {
      expect(isOpen(cn, `${day}T${time}:00+08:00`), `${day} ${time}`).toBe(trading);
    }
    for (const time of ["09:29", "11:30", "12:59", "14:57"]) {
      expect(isOpen(cn, `${day}T${time}:00+08:00`), `${day} ${time}`).toBe(false);
    }
  }
});

test("七段假期内预挂均在公告指定的复市日开盘生效", () => {
  for (const [start, , resume] of closures) {
    expect(window(cn, `2027-${start}T10:00:00+08:00`)[0]).toBe(`2027-${resume}T01:30:00Z`);
  }
});
