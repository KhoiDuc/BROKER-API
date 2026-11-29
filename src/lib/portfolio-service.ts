import { prisma } from "./prisma";
import { ensureId, fromBrokerPortfolio, mapDividend, mapLot, mapNote, mapPosition, mapSell, normalizeSymbol, parseDate, toBrokerPortfolio, toPositionUpsert } from "./mapper";
import type { BrokerPortfolioJson, BrokerPositionJson, BrokerLotJson, BrokerSellJson, BrokerNoteJson, BrokerDividendJson } from "./types";
import type { PositionStatus, NoteKind, LevelInputMode, BuyLot, Sell, Note, Dividend, Position } from "@prisma/client";

const positionInclude = {
  buys: true,
  sells: true,
  notes: true,
  dividends: true,
} as const;

// ── Portfolio-level ──

export async function getPortfolio() {
  const rows = await prisma.position.findMany({
    include: positionInclude,
    orderBy: { symbol: "asc" },
  });
  return toBrokerPortfolio(rows);
}

export async function getPosition(idOrSymbol: string) {
  const row = await findPosition(idOrSymbol, true);
  if (!row) return null;
  return mapPosition(row);
}

export async function savePortfolio(portfolio: BrokerPortfolioJson) {
  const positions = fromBrokerPortfolio(portfolio);
  const activeSymbols = new Set<string>();
  for (const pos of positions) {
    if (!pos.isArchived) {
      if (activeSymbols.has(pos.symbol)) {
        throw new Error(`Duplicate active position for symbol ${pos.symbol}`);
      }
      activeSymbols.add(pos.symbol);
    }
  }
  console.log(JSON.stringify({ level: "info", msg: "portfolio-import-start", count: positions.length }));

  try {
    await prisma.$transaction(
      async (tx) => {
        await tx.buyLot.deleteMany();
        await tx.sell.deleteMany();
        await tx.note.deleteMany();
        await tx.dividend.deleteMany();
        await tx.position.deleteMany();

        for (const position of positions) {
          await tx.position.create({
            data: positionCreateData(position),
          });
        }
      },
      { timeout: 30_000, maxWait: 10_000 },
    );

    console.log(JSON.stringify({ level: "info", msg: "portfolio-import-ok", count: positions.length }));
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ level: "error", msg: "portfolio-import-fail", error: msg }));
    throw new Error(`Import failed: ${msg}`);
  }

  return getPortfolio();
}

// ── Position CRUD ──

function positionCreateData(input: ReturnType<typeof toPositionUpsert>) {
  return {
    ...(input.id ? { id: input.id } : {}),
    symbol: input.symbol,
    sector: input.sector,
    status: input.status,
    stopLoss: input.stopLoss,
    stopLossMode: input.stopLossMode,
    stopLossInput: input.stopLossInput,
    targetPrice: input.targetPrice,
    targetPriceMode: input.targetPriceMode,
    targetPriceInput: input.targetPriceInput,
    weightPct: input.weightPct,
    entryLow: input.entryLow,
    entryHigh: input.entryHigh,
    recommendationText: input.recommendationText,
    tags: input.tags,
    isArchived: input.isArchived,
    buys: { create: input.buys },
    sells: { create: input.sells },
    notes: { create: input.notes },
    dividends: { create: input.dividends },
  };
}

export async function createPosition(data: BrokerPositionJson) {
  const input = toPositionUpsert(data, data.status === "DaDong");
  if (!input.isArchived) {
    const existingActive = await prisma.position.findFirst({
      where: { symbol: input.symbol, isArchived: false },
    });
    if (existingActive) {
      throw new Error(`Position ${input.symbol} already has an active position`);
    }
  }
  const created = await prisma.position.create({
    data: positionCreateData(input),
    include: positionInclude,
  });
  return mapPosition(created);
}

export async function updatePositionFull(idOrSymbol: string, data: BrokerPositionJson) {
  const position = await requirePosition(idOrSymbol);

  const nextArchived = data.status === "DaDong" ? true : position.isArchived;
  const input = toPositionUpsert({ ...data, symbol: position.symbol }, nextArchived);

  // 1 transaction: update position + delete all children + re-create
  const updated = await prisma.$transaction([
    prisma.buyLot.deleteMany({ where: { positionId: position.id } }),
    prisma.sell.deleteMany({ where: { positionId: position.id } }),
    prisma.note.deleteMany({ where: { positionId: position.id } }),
    prisma.dividend.deleteMany({ where: { positionId: position.id } }),
    prisma.position.update({
      where: { id: position.id },
      data: {
        sector: input.sector,
        status: input.status,
        stopLoss: input.stopLoss,
        stopLossMode: input.stopLossMode,
        stopLossInput: input.stopLossInput,
        targetPrice: input.targetPrice,
        targetPriceMode: input.targetPriceMode,
        targetPriceInput: input.targetPriceInput,
        weightPct: input.weightPct,
        entryLow: input.entryLow,
        entryHigh: input.entryHigh,
        recommendationText: input.recommendationText,
        tags: input.tags,
        isArchived: input.isArchived,
        buys: { create: input.buys },
        sells: { create: input.sells },
        notes: { create: input.notes },
        dividends: { create: input.dividends },
      },
      include: positionInclude,
    }),
  ]);

  return mapPosition(updated[4] as Position & { buys: BuyLot[]; sells: Sell[]; notes: Note[]; dividends: Dividend[] });
}

export async function deletePosition(idOrSymbol: string) {
  const position = await requirePosition(idOrSymbol);
  await prisma.position.delete({ where: { id: position.id } });
}

export async function archivePosition(
  idOrSymbol: string,
  isArchived: boolean,
  status?: PositionStatus,
) {
  const position = await requirePosition(idOrSymbol);
  if (!isArchived) {
    const conflict = await prisma.position.findFirst({
      where: { symbol: position.symbol, isArchived: false, id: { not: position.id } },
    });
    if (conflict) {
      throw new Error(`Position ${position.symbol} already has an active position`);
    }
  }
  const updated = await prisma.position.update({
    where: { id: position.id },
    data: {
      isArchived,
      ...(status ? { status } : {}),
    },
    include: positionInclude,
  });
  return mapPosition(updated);
}

// ── BuyLot CRUD ──

export async function addLot(idOrSymbol: string, data: BrokerLotJson) {
  const position = await requirePosition(idOrSymbol);
  const sym = position.symbol;

  const created = await prisma.buyLot.create({
    data: {
      id: ensureId(data.id, `${sym.toLowerCase()}b`),
      positionId: position.id,
      boughtAt: parseDate(data.boughtAt),
      price: data.price,
      quantity: data.quantity ?? null,
      stopLoss: data.stopLoss ?? null,
      stopLossMode: (data.stopLossMode ?? null) as LevelInputMode | null,
      stopLossInput: data.stopLossInput ?? null,
      targetPrice: data.targetPrice ?? null,
      targetPriceMode: (data.targetPriceMode ?? null) as LevelInputMode | null,
      targetPriceInput: data.targetPriceInput ?? null,
      note: data.note?.trim() ?? null,
      tags: data.tags ?? [],
    },
  });
  return mapLot(created);
}

export async function updateLot(symbol: string, lotId: string, data: BrokerLotJson) {
  const position = await requirePosition(symbol);
  const result = await prisma.buyLot.updateMany({
    where: { id: lotId, positionId: position.id },
    data: {
      boughtAt: parseDate(data.boughtAt),
      price: data.price,
      quantity: data.quantity ?? null,
      stopLoss: data.stopLoss ?? null,
      stopLossMode: (data.stopLossMode ?? null) as LevelInputMode | null,
      stopLossInput: data.stopLossInput ?? null,
      targetPrice: data.targetPrice ?? null,
      targetPriceMode: (data.targetPriceMode ?? null) as LevelInputMode | null,
      targetPriceInput: data.targetPriceInput ?? null,
      note: data.note?.trim() ?? null,
      tags: data.tags ?? [],
    },
  });
  if (result.count === 0) throw new Error(`Lot ${lotId} not found`);
  const updated = await prisma.buyLot.findUnique({ where: { id: lotId } });
  if (!updated) throw new Error(`Lot ${lotId} not found`);
  return mapLot(updated);
}

export async function deleteLot(symbol: string, lotId: string) {
  const position = await requirePosition(symbol);
  const result = await prisma.buyLot.deleteMany({ where: { id: lotId, positionId: position.id } });
  if (result.count === 0) throw new Error(`Lot ${lotId} not found`);
}

// ── Sell CRUD ──

export async function addSell(idOrSymbol: string, data: BrokerSellJson) {
  const position = await requirePosition(idOrSymbol);
  const sym = position.symbol;

  const created = await prisma.sell.create({
    data: {
      id: ensureId(data.id, `${sym.toLowerCase()}s`),
      positionId: position.id,
      soldAt: parseDate(data.soldAt),
      price: data.price,
      quantity: data.quantity ?? null,
      fee: data.fee ?? null,
      tax: data.tax ?? null,
      note: data.note?.trim() ?? null,
    },
  });
  return mapSell(created);
}

export async function updateSell(symbol: string, sellId: string, data: BrokerSellJson) {
  const position = await requirePosition(symbol);
  const result = await prisma.sell.updateMany({
    where: { id: sellId, positionId: position.id },
    data: {
      soldAt: parseDate(data.soldAt),
      price: data.price,
      quantity: data.quantity ?? null,
      fee: data.fee ?? null,
      tax: data.tax ?? null,
      note: data.note?.trim() ?? null,
    },
  });
  if (result.count === 0) throw new Error(`Sell ${sellId} not found`);
  const updated = await prisma.sell.findUnique({ where: { id: sellId } });
  if (!updated) throw new Error(`Sell ${sellId} not found`);
  return mapSell(updated);
}

export async function deleteSell(symbol: string, sellId: string) {
  const position = await requirePosition(symbol);
  const result = await prisma.sell.deleteMany({ where: { id: sellId, positionId: position.id } });
  if (result.count === 0) throw new Error(`Sell ${sellId} not found`);
}

// ── Note CRUD ──

export async function addNote(idOrSymbol: string, data: BrokerNoteJson) {
  const position = await requirePosition(idOrSymbol);
  const sym = position.symbol;

  const created = await prisma.note.create({
    data: {
      id: ensureId(data.id, `${sym.toLowerCase()}n`),
      positionId: position.id,
      at: parseDate(data.at),
      kind: (data.kind ?? "Broker") as NoteKind,
      text: data.text?.trim() ?? "",
      aiExplain: data.aiExplain?.trim() ?? null,
    },
  });
  return mapNote(created);
}

export async function updateNote(symbol: string, noteId: string, data: BrokerNoteJson) {
  const position = await requirePosition(symbol);
  const result = await prisma.note.updateMany({
    where: { id: noteId, positionId: position.id },
    data: {
      at: parseDate(data.at),
      kind: (data.kind ?? "Broker") as NoteKind,
      text: data.text?.trim() ?? "",
      aiExplain: data.aiExplain?.trim() ?? null,
    },
  });
  if (result.count === 0) throw new Error(`Note ${noteId} not found`);
  const updated = await prisma.note.findUnique({ where: { id: noteId } });
  if (!updated) throw new Error(`Note ${noteId} not found`);
  return mapNote(updated);
}

export async function deleteNote(symbol: string, noteId: string) {
  const position = await requirePosition(symbol);
  const result = await prisma.note.deleteMany({ where: { id: noteId, positionId: position.id } });
  if (result.count === 0) throw new Error(`Note ${noteId} not found`);
}

// ── Dividend CRUD ──

export async function addDividend(idOrSymbol: string, data: BrokerDividendJson) {
  const position = await requirePosition(idOrSymbol);
  const sym = position.symbol;

  const created = await prisma.dividend.create({
    data: {
      id: ensureId(data.id, `${sym.toLowerCase()}d`),
      positionId: position.id,
      exDate: parseDate(data.exDate),
      payDate: data.payDate ? parseDate(data.payDate) : null,
      amountPerShare: data.amountPerShare,
      quantity: data.quantity,
      note: data.note?.trim() ?? null,
    },
  });
  return mapDividend(created);
}

export async function updateDividend(symbol: string, dividendId: string, data: BrokerDividendJson) {
  const position = await requirePosition(symbol);
  const result = await prisma.dividend.updateMany({
    where: { id: dividendId, positionId: position.id },
    data: {
      exDate: parseDate(data.exDate),
      payDate: data.payDate ? parseDate(data.payDate) : null,
      amountPerShare: data.amountPerShare,
      quantity: data.quantity,
      note: data.note?.trim() ?? null,
    },
  });
  if (result.count === 0) throw new Error(`Dividend ${dividendId} not found`);
  const updated = await prisma.dividend.findUnique({ where: { id: dividendId } });
  if (!updated) throw new Error(`Dividend ${dividendId} not found`);
  return mapDividend(updated);
}

export async function deleteDividend(symbol: string, dividendId: string) {
  const position = await requirePosition(symbol);
  const result = await prisma.dividend.deleteMany({ where: { id: dividendId, positionId: position.id } });
  if (result.count === 0) throw new Error(`Dividend ${dividendId} not found`);
}

async function findPosition(idOrSymbol: string, includeChildren: true): Promise<(Position & { buys: BuyLot[]; sells: Sell[]; notes: Note[]; dividends: Dividend[] }) | null>;
async function findPosition(idOrSymbol: string, includeChildren: false): Promise<Position | null>;
async function findPosition(idOrSymbol: string, includeChildren: boolean) {
  const include = includeChildren ? positionInclude : undefined;
  const byId = await prisma.position.findUnique({
    where: { id: idOrSymbol },
    include,
  });
  if (byId) return byId;

  const sym = normalizeSymbol(idOrSymbol);
  const active = await prisma.position.findFirst({
    where: { symbol: sym, isArchived: false },
    include,
  });
  if (active) return active;

  return prisma.position.findFirst({
    where: { symbol: sym },
    orderBy: { updatedAt: "desc" },
    include,
  });
}

async function requirePosition(idOrSymbol: string) {
  const position = await findPosition(idOrSymbol, false);
  if (!position) throw new Error(`Position ${idOrSymbol} not found`);
  return position;
}