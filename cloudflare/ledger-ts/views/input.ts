import { InvalidBody } from "../input";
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

/** 视图请求的校验错误带上原始字段和值，客户端据此定位输入框。 */
export function parseFields<T>(schema: z.ZodType<T>, raw: unknown, source: "body" | "query"): T {
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.map((issue) => {
    const input = issue.path.reduce<unknown>(
      (v, k) => (v && typeof v === "object" ? Reflect.get(v, k) : undefined),
      raw,
    );
    const loc = [source, ...issue.path];
    if (issue.code === "too_small" || issue.code === "too_big") {
      const lower = issue.code === "too_small";
      const bound = lower ? issue.minimum : issue.maximum;
      if (issue.origin === "string") {
        const phrase = lower ? "at least" : "at most";
        return {
          type: lower ? "string_too_short" : "string_too_long",
          loc,
          input,
          msg: `String should have ${phrase} ${bound} character${bound === 1 ? "" : "s"}`,
          ctx: { [lower ? "min_length" : "max_length"]: bound },
        };
      }
      if (issue.origin === "number") {
        return {
          type: lower ? "greater_than_equal" : "less_than_equal",
          loc,
          input,
          msg: `Input should be ${lower ? "greater" : "less"} than or equal to ${bound}`,
          ctx: { [lower ? "ge" : "le"]: bound },
        };
      }
    }
    if (
      issue.code === "invalid_format" &&
      issue.format === "date" &&
      typeof input === "string" &&
      input.length < 10
    ) {
      const detail = "input is too short";
      return {
        type: "date_from_datetime_parsing",
        loc,
        input,
        msg: "Input should be a valid date or datetime, " + detail,
        ctx: { error: detail },
      };
    }
    return { type: issue.code, loc, input, msg: issue.message };
  });
  throw new InvalidBody(issues);
}
