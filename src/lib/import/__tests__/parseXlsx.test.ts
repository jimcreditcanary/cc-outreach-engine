import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import { parseXlsx } from "../parse";

describe("parseXlsx", () => {
  it("reads the first sheet as strings, including a pound sign", () => {
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([
      ["Name", "Amount"],
      ["Acme", "£10"],
    ]);
    XLSX.utils.book_append_sheet(wb, ws, "Deals");
    const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;

    expect(parseXlsx(buf)).toEqual([{ Name: "Acme", Amount: "£10" }]);
  });

  it("fills a {tag} cell the way onboarding docgen does", () => {
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([["Hello {company}"]]);
    XLSX.utils.book_append_sheet(wb, ws, "Sheet1");
    const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;

    const loaded = XLSX.read(buf, { type: "buffer" });
    const cell = loaded.Sheets.Sheet1?.A1 as { v?: unknown; w?: unknown };
    cell.v = String(cell.v).replace(/\{(\w+)\}/g, () => "Acme");
    delete cell.w;
    const out = XLSX.write(loaded, { type: "buffer", bookType: "xlsx" }) as Buffer;
    const again = XLSX.read(out, { type: "buffer" });

    expect(again.Sheets.Sheet1?.A1?.v).toBe("Hello Acme");
  });
});
