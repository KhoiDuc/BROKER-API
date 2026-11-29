import { describe, expect, it } from "vitest";
import { mergeCsvPortfolio, previewHash, rowsToPortfolio } from "./csv-portfolio";

describe("rowsToPortfolio", () => {
  it("groups buys and closed symbols", () => {
    const rows = [
      { symbol: "VNM", sector: "Food", status: "NamGiu", kind: "buy", date: "2026-03-02", price: "60.5", quantity: "100", fee: "", tax: "", amountPerShare: "", note: "" },
      { symbol: "FPT", sector: "Tech", status: "DaDong", kind: "sell", date: "2026-03-03", price: "120", quantity: "100", fee: "1", tax: "1", amountPerShare: "", note: "" },
    ];
    const portfolio = rowsToPortfolio(rows);
    expect(portfolio.positions).toHaveLength(1);
    expect(portfolio.positions[0].buys).toHaveLength(1);
    expect(portfolio.closedPositions).toHaveLength(1);
    expect(previewHash(rows)).toBe(previewHash(rows));
  });

  it("preserves notes, stopLoss, targetPrice, and tags when merging CSV import", () => {
    const current = {
      updatedAt: "2026-03-01T00:00:00.000Z",
      positions: [
        {
          id: "pos-vnm-1",
          symbol: "VNM",
          sector: "Food",
          status: "NamGiu" as const,
          stopLoss: 55,
          targetPrice: 70,
          tags: ["bluechip"],
          buys: [],
          notes: [{ id: "n1", at: "2026-03-01T10:00:00.000Z", kind: "Broker" as const, text: "Keep this note" }],
        },
      ],
    };
    const imported = rowsToPortfolio([
      { symbol: "VNM", sector: "Consumer", status: "NamGiu", kind: "buy", date: "2026-03-02", price: "60.5", quantity: "100", fee: "", tax: "", amountPerShare: "", note: "" },
    ]);
    const merged = mergeCsvPortfolio(current, imported);
    expect(merged.positions[0].id).toBe("pos-vnm-1");
    expect(merged.positions[0].stopLoss).toBe(55);
    expect(merged.positions[0].targetPrice).toBe(70);
    expect(merged.positions[0].tags).toEqual(["bluechip"]);
    expect(merged.positions[0].notes).toHaveLength(1);
    expect(merged.positions[0].buys).toHaveLength(1);
  });
});
