/**
 * @file รวมเอกสารขายเชื่อที่นำเข้า ให้ 1 ลูกค้าต่อ 1 วัน เหลือเอกสารเดียว
 *
 * ใช้กับรายการที่สร้างจากการนำเข้าไฟล์ "รายชื่อลูกค้าพร้อมต้นทุน" (มี fileId และคำอธิบาย "ขายสินค้าเชื่อ …")
 * ที่นำเข้าก่อนที่การนำเข้าจะรวมแถวให้เอง — แต่ละแถวในไฟล์เคยเป็นเอกสารแยกกัน
 *
 * - จัดกลุ่มตาม ไฟล์ที่นำเข้า + คู่ค้า + วันที่ (คงไฟล์ไว้ในกลุ่ม เพื่อให้ลบไฟล์แล้วรายการถูกลบตามได้ถูกต้อง)
 * - รวมยอดแต่ละบัญชีเป็นบรรทัดเดียว เก็บรายการแรกของกลุ่มไว้ (id เดิม) ลบรายการที่เหลือ
 * - รายการที่อ้างถึงเอกสารที่ถูกรวม (appliesTo / เลขที่ในคำอธิบาย) และข้อมูลต้นทุน/ขาย (customerCosts)
 *   ชี้ไปที่เอกสารที่เก็บไว้แทน
 * - ไม่แตะรายการในงวดที่ปิดแล้ว
 * ฟังก์ชันนี้ไม่แก้ state — คืนอาร์เรย์ใหม่สำหรับบันทึก
 */
import { toIsoDate } from "../utils/date.js";
import { AMOUNT_EPSILON } from "./constants.js";
import { findAccountForRole } from "./accounts.js";
import { isDateLocked } from "./journal.js";
import { compareEntriesByDateTime, roundMoney } from "./posting.js";

const CREDIT_SALE_DESC_PREFIX = "ขายสินค้าเชื่อ";

/** รายการขายเชื่อที่มาจากการนำเข้าไฟล์ "รายชื่อลูกค้าพร้อมต้นทุน" */
export function isImportedCreditSale(entry) {
  return Boolean(entry && entry.fileId && entry.kind === "general" && !entry.source && !entry.appliesTo
    && String(entry.desc || "").startsWith(CREDIT_SALE_DESC_PREFIX)
    && (entry.customerId || entry.customerName) && toIsoDate(entry.date));
}

const groupKeyOf = (entry) => JSON.stringify([
  entry.fileId, entry.customerId || "", entry.customerId ? "" : entry.customerName || "", toIsoDate(entry.date),
]);

/**
 * รวมบรรทัดของหลายรายการ: บัญชีเดียวกันรวมเป็นบรรทัดเดียว (หักกลบเดบิต/เครดิต)
 * ลำดับบรรทัดตามที่พบครั้งแรก — รายการที่บรรทัดแรกเป็นลูกหนี้การค้ามาก่อน (รหัสเอกสารตามบัญชีบรรทัดที่ 1)
 */
function mergeLines(groupEntries, receivableAccountId) {
  const ordered = [...groupEntries].sort((left, right) =>
    Number(left.lines?.[0]?.accountId !== receivableAccountId) - Number(right.lines?.[0]?.accountId !== receivableAccountId)
    || (right.lines?.length || 0) - (left.lines?.length || 0));
  const totals = new Map();
  ordered.forEach((entry) => (entry.lines || []).forEach((line) => {
    const net = (totals.get(line.accountId) || 0) + (Number(line.debit) || 0) - (Number(line.credit) || 0);
    totals.set(line.accountId, net);
  }));
  const lines = [];
  totals.forEach((net, accountId) => {
    const amount = roundMoney(Math.abs(net));
    if (amount < AMOUNT_EPSILON) return;
    lines.push({ accountId, debit: net > 0 ? amount : 0, credit: net < 0 ? amount : 0 });
  });
  return lines;
}

/**
 * @param {object[]} entries
 * @param {object[]} customerCosts
 * @returns {{ entries: object[], customerCosts: object[], groupCount: number, removedCount: number,
 *             skippedLockedCount: number, customerCostsChanged: boolean }}
 *   groupCount = จำนวนเอกสารที่ได้จากการรวม, removedCount = จำนวนรายการที่ถูกรวมเข้าไป (ถูกลบ)
 */
export function planCreditSaleMerge(entries, customerCosts = []) {
  const groups = new Map();
  let skippedLockedCount = 0;
  entries.forEach((entry) => {
    if (!isImportedCreditSale(entry)) return;
    if (isDateLocked(entry.date)) {
      skippedLockedCount += 1;
      return;
    }
    const key = groupKeyOf(entry);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  });

  const receivableAccountId = findAccountForRole("receivable")?.id || "";
  const now = new Date().toISOString();
  const keptById = new Map(); // id ที่เก็บไว้ → รายการที่รวมแล้ว
  const keeperOf = new Map(); // id ที่ถูกรวม → id ที่เก็บไว้
  const renamedNumbers = new Map(); // เลขที่ที่ถูกรวม → เลขที่ของเอกสารที่เก็บไว้
  let groupCount = 0;
  groups.forEach((groupEntries) => {
    if (groupEntries.length < 2) return;
    groupCount += 1;
    groupEntries.sort((left, right) => compareEntriesByDateTime(left, right)
      || String(left.docNo || "").localeCompare(String(right.docNo || ""), "th-TH", { numeric: true }));
    const [keeper, ...others] = groupEntries;
    keptById.set(keeper.id, { ...keeper, lines: mergeLines(groupEntries, receivableAccountId), updatedAt: now });
    others.forEach((entry) => {
      keeperOf.set(entry.id, keeper.id);
      if (entry.docNo && keeper.docNo) renamedNumbers.set(String(entry.docNo), String(keeper.docNo));
    });
  });

  if (!groupCount) {
    return { entries, customerCosts, groupCount: 0, removedCount: 0, skippedLockedCount, customerCostsChanged: false };
  }

  const numberInTextPattern = /[A-Z0-9]{1,10}-\d{6}-\d{4,}/g;
  const nextEntries = [];
  entries.forEach((entry) => {
    if (keeperOf.has(entry.id)) return;
    let nextEntry = keptById.get(entry.id) || entry;
    if (nextEntry.appliesTo && keeperOf.has(nextEntry.appliesTo)) {
      nextEntry = { ...nextEntry, appliesTo: keeperOf.get(nextEntry.appliesTo) };
    }
    if (nextEntry.desc && !isDateLocked(nextEntry.date) && !keptById.has(entry.id)) {
      const desc = String(nextEntry.desc).replace(numberInTextPattern, (number) => renamedNumbers.get(number) || number);
      if (desc !== nextEntry.desc) nextEntry = { ...nextEntry, desc };
    }
    nextEntries.push(nextEntry);
  });

  // ข้อมูลต้นทุน/ขายที่ผูกกับรายการ: ชี้ไปที่เอกสารที่เก็บไว้ แล้วรวมแถวที่ชี้เอกสารเดียวกัน
  let customerCostsChanged = false;
  const costByEntryId = new Map();
  const nextCustomerCosts = [];
  customerCosts.forEach((record) => {
    const entryId = record.entryId && (keeperOf.get(record.entryId) || record.entryId);
    if (!entryId || !(keptById.has(entryId))) {
      nextCustomerCosts.push(record);
      return;
    }
    customerCostsChanged = true;
    const existing = costByEntryId.get(entryId);
    if (existing) {
      existing.cost = roundMoney((Number(existing.cost) || 0) + (Number(record.cost) || 0));
      existing.price = roundMoney((Number(existing.price) || 0) + (Number(record.price) || 0));
      return;
    }
    const merged = { ...record, entryId };
    costByEntryId.set(entryId, merged);
    nextCustomerCosts.push(merged);
  });

  return {
    entries: nextEntries,
    customerCosts: customerCostsChanged ? nextCustomerCosts : customerCosts,
    groupCount,
    removedCount: keeperOf.size,
    skippedLockedCount,
    customerCostsChanged,
  };
}
