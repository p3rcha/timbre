import { describe, expect, test } from "bun:test";
import { CabysSnapshotError, parseCabysSnapshot } from "./snapshot";

const FIXTURE = await Bun.file(
  new URL("../../test/fixtures/cabys/snapshot-2026-01-01.jsonl", import.meta.url),
).text();

describe("parseCabysSnapshot", () => {
  test("parses every row of the fixture", () => {
    expect(parseCabysSnapshot(FIXTURE)).toHaveLength(5);
  });

  test("converts the rate to a two-decimal string, never a number", () => {
    const [first] = parseCabysSnapshot(FIXTURE);
    expect(first!.rate).toBe("13.00");
    expect(typeof first!.rate).toBe("string");
  });

  test("classifies goods and services by the first digit", () => {
    const rows = parseCabysSnapshot(FIXTURE);
    const byCode = new Map(rows.map((r) => [r.code, r]));
    // 0-4 are merchandise; 5-9 are services. 4 and 7 straddle the boundary.
    expect(byCode.get("4233201000000")!.isService).toBe(false);
    expect(byCode.get("7331100000000")!.isService).toBe(true);
    expect(byCode.get("9312001000000")!.isService).toBe(true);
    expect(byCode.get("0111101000200")!.isService).toBe(false);
  });

  test("ignores blank lines and trailing whitespace", () => {
    expect(parseCabysSnapshot(`\n${FIXTURE}\n\n`)).toHaveLength(5);
  });

  test("rejects a code that is not exactly 13 digits, naming the line", () => {
    const bad = '{"codigo":"123","descripcion":"x","impuesto":13,"categorias":[]}';
    try {
      parseCabysSnapshot(bad);
      throw new Error("expected parseCabysSnapshot to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(CabysSnapshotError);
      expect((error as CabysSnapshotError).line).toBe(1);
      expect((error as CabysSnapshotError).code).toBe("CABYS_SNAPSHOT_INVALID");
    }
  });

  test("rejects a non-numeric or out-of-band rate", () => {
    const bad = '{"codigo":"2312000000300","descripcion":"x","impuesto":101,"categorias":[]}';
    expect(() => parseCabysSnapshot(bad)).toThrow(CabysSnapshotError);
  });

  test("rejects malformed JSON, naming the line", () => {
    const bad = `${FIXTURE}\nnot json`;
    // Derived from the fixture's own content rather than hardcoded: the
    // fixture deliberately has no trailing newline, so `FIXTURE.split("\n")`
    // has one element per row; the appended "not json" lands one line past
    // that. This holds whether or not the fixture ever gains a trailing
    // newline (e.g. from an editor's "insert final newline" setting).
    const expectedLine = FIXTURE.split("\n").length + 1;
    try {
      parseCabysSnapshot(bad);
      throw new Error("expected parseCabysSnapshot to throw");
    } catch (error) {
      expect((error as CabysSnapshotError).line).toBe(expectedLine);
    }
  });

  test("rejects a null line, naming the line", () => {
    try {
      parseCabysSnapshot("null");
      throw new Error("expected parseCabysSnapshot to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(CabysSnapshotError);
      expect((error as CabysSnapshotError).line).toBe(1);
    }
  });

  test("rejects a non-object scalar line, naming the line", () => {
    try {
      parseCabysSnapshot('"just a string"');
      throw new Error("expected parseCabysSnapshot to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(CabysSnapshotError);
      expect((error as CabysSnapshotError).line).toBe(1);
    }
  });

  test("defaults a missing estado to the empty string", () => {
    const row = '{"codigo":"2312000000300","descripcion":"x","impuesto":13,"categorias":[]}';
    expect(parseCabysSnapshot(row)[0]!.status).toBe("");
  });
});
