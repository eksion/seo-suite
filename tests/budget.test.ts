import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createGuard, DEFAULT_BUDGETS, dayOf, validLimits } from "../src/providers/budget.ts";

const dirs: string[] = [];
afterEach(() => void dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const mk = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "ss-budget-"));
  dirs.push(d);
  return { dir: d, guard: createGuard({ configDir: d, env: {} }) };
};
const T = (iso: string) => new Date(iso);
const D1 = T("2026-12-16T09:00:00");
const D2 = T("2026-12-17T09:00:00");

describe("createGuard(): counting and decisions", () => {
  test("a fresh day is allowed with nothing used and the built-in limits", async () => {
    const { guard } = mk();
    const d = await guard.check("pagespeed", { now: D1 });
    expect(d.allow).toBe(true);
    expect(d.snapshot).toMatchObject({ usedToday: 0, confirmAfter: DEFAULT_BUDGETS["pagespeed"]?.confirmAfter, source: "default", unit: "requests" });
  });

  test("record() adds up and survives a new guard instance (stored on disk)", async () => {
    const { dir, guard } = mk();
    await guard.record("pagespeed", 3, D1);
    await guard.record("pagespeed", 2, D1);
    const again = createGuard({ configDir: dir, env: {} });
    expect((await again.snapshot("pagespeed", D1))?.usedToday).toBe(5);
  });

  test("past the soft limit the user must agree; with confirm the call is allowed", async () => {
    const { guard } = mk();
    const soft = DEFAULT_BUDGETS["pagespeed"]?.confirmAfter ?? 10;
    await guard.record("pagespeed", soft, D1);
    const no = await guard.check("pagespeed", { now: D1 });
    expect(no.allow).toBe(false);
    if (!no.allow) {
      expect(no.reason).toBe("confirm");
      expect(no.hint).toContain("agreement");
    }
    expect((await guard.check("pagespeed", { now: D1, confirm: true })).allow).toBe(true);
  });

  test("past the hard limit nothing is allowed, even with confirm", async () => {
    const { guard } = mk();
    const hard = DEFAULT_BUDGETS["pagespeed"]?.dailyLimit ?? 100;
    await guard.record("pagespeed", hard, D1);
    const d = await guard.check("pagespeed", { now: D1, confirm: true });
    expect(d.allow).toBe(false);
    if (!d.allow) {
      expect(d.reason).toBe("limit");
      expect(d.hint).toContain("budget_set");
    }
  });

  test("a bulk plan is judged as a whole: units that would cross a limit are refused or need agreement up front", async () => {
    const { guard } = mk();
    const soft = DEFAULT_BUDGETS["pagespeed"]?.confirmAfter ?? 10;
    const hard = DEFAULT_BUDGETS["pagespeed"]?.dailyLimit ?? 100;
    expect((await guard.check("pagespeed", { now: D1, units: soft })).allow).toBe(true);
    expect((await guard.check("pagespeed", { now: D1, units: soft + 1 })).allow).toBe(false);
    const over = await guard.check("pagespeed", { now: D1, units: hard + 1, confirm: true });
    expect(!over.allow && over.reason).toBe("limit");
  });

  test("a new calendar day starts from zero, and providers do not share a count", async () => {
    const { guard } = mk();
    await guard.record("pagespeed", 50, D1);
    expect((await guard.snapshot("pagespeed", D2))?.usedToday).toBe(0);
    expect((await guard.snapshot("crux", D1))?.usedToday).toBe(0);
  });

  test("unknown providers have no budget and are refused loudly", async () => {
    const { guard } = mk();
    expect(await guard.snapshot("nope", D1)).toBeNull();
    await expect(guard.check("nope", { now: D1 })).rejects.toThrow(RangeError);
  });

  test("only the last 14 days are kept", async () => {
    const { dir, guard } = mk();
    for (let i = 1; i <= 20; i += 1) await guard.record("pagespeed", 1, T(`2026-11-${String(i).padStart(2, "0")}T10:00:00`));
    const file = JSON.parse(fs.readFileSync(path.join(dir, "usage.json"), "utf8")) as { days: Record<string, unknown> };
    expect(Object.keys(file.days)).toHaveLength(14);
  });

  test("a damaged usage file counts as nothing used instead of crashing", async () => {
    const { dir, guard } = mk();
    fs.writeFileSync(path.join(dir, "usage.json"), "{oops");
    expect((await guard.snapshot("pagespeed", D1))?.usedToday).toBe(0);
    await guard.record("pagespeed", 1, D1);
    expect((await guard.snapshot("pagespeed", D1))?.usedToday).toBe(1);
  });

  test("negative or non-numeric stored counts are ignored", async () => {
    const { dir, guard } = mk();
    fs.writeFileSync(path.join(dir, "usage.json"), JSON.stringify({ v: 1, days: { [dayOf(D1)]: { pagespeed: -50, crux: "x" } } }));
    expect((await guard.snapshot("pagespeed", D1))?.usedToday).toBe(0);
    expect((await guard.snapshot("crux", D1))?.usedToday).toBe(0);
  });
});

describe("limits the user sets", () => {
  test("setLimits changes the limits and is reported as source 'user'", async () => {
    const { guard } = mk();
    await guard.setLimits("pagespeed", { confirmAfter: 3, dailyLimit: 5 });
    const s = await guard.snapshot("pagespeed", D1);
    expect(s).toMatchObject({ confirmAfter: 3, dailyLimit: 5, source: "user", remaining: 5 });
    await guard.record("pagespeed", 3, D1);
    expect((await guard.check("pagespeed", { now: D1 })).allow).toBe(false);
  });

  test("bad limits are refused: zero, fractions, soft above hard, absurdly high", async () => {
    const { guard } = mk();
    for (const l of [{ confirmAfter: 0, dailyLimit: 5 }, { confirmAfter: 1.5, dailyLimit: 5 }, { confirmAfter: 9, dailyLimit: 5 }, { confirmAfter: 1, dailyLimit: 1_000_000 }]) {
      await expect(guard.setLimits("pagespeed", l)).rejects.toThrow(RangeError);
      expect(validLimits(l)).not.toBeNull();
    }
    expect((await guard.snapshot("pagespeed", D1))?.source).toBe("default");
  });

  test("a hand-edited limits file with invalid values falls back to the defaults", async () => {
    const { dir, guard } = mk();
    fs.writeFileSync(path.join(dir, "limits.json"), JSON.stringify({ pagespeed: { confirmAfter: 500, dailyLimit: 5 } }));
    expect((await guard.snapshot("pagespeed", D1))?.source).toBe("default");
  });

  test("files are private (0600) and no temporary files stay behind", async () => {
    const { dir, guard } = mk();
    await guard.record("pagespeed", 1, D1);
    await guard.setLimits("crux", { confirmAfter: 2, dailyLimit: 4 });
    if (process.platform !== "win32") for (const f of ["usage.json", "limits.json"]) expect(fs.statSync(path.join(dir, f)).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dir).sort()).toEqual(["limits.json", "usage.json"]);
  });
});
