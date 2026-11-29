import { z } from "zod";
import { D } from "../trading/accounting";

/** 与 Decimal(max_digits=15) 同时保留提交价格的有效尾零。 */
export function positiveDecimal(places: number) {
  return z.union([z.string(), z.number()]).transform((value, ctx) => {
    const text = String(value).trim();
    const parts = /^\+?(\d+(?:\.\d*)?|\.\d+)(?:[eE]([+-]?\d+))?$/.exec(text);
    if (parts) {
      const n = new D(text),
        exponent = Number(parts[2] ?? 0) - (parts[1].split(".")[1]?.length ?? 0);
      if (n.isFinite() && n.gt(0) && n.e < 15 - places && n.decimalPlaces() <= places) {
        const coefficient = parts[1].replace(".", "").replace(/^0+/, "");
        const adjusted = coefficient.length + exponent - 1;
        if (exponent > 0 || adjusted < -6) {
          const mantissa = coefficient[0] + (coefficient.length > 1 ? "." + coefficient.slice(1) : "");
          return mantissa + "E" + (adjusted >= 0 ? "+" : "") + adjusted;
        }
        return n.toFixed(-exponent);
      }
    }
    ctx.addIssue({ code: "custom", message: "金额超出允许的有效位数或小数位数" });
    return z.NEVER;
  });
}
