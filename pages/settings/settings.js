/**
 * @file หน้า "การตั้งค่า"
 *
 * - ข้อมูลกิจการ งวดบัญชี และอัตรา VAT เริ่มต้น
 * - บัญชีที่ใช้ลงบัญชีอัตโนมัติ (ลูกหนี้ เจ้าหนี้ ภาษี กำไรสะสม)
 * - ปิดงวดบัญชี (สร้างรายการปิดบัญชี) และล็อกงวด
 * - ซ่อมแซมลำดับเลขที่เอกสาร และสำรอง/กู้คืนข้อมูลเป็นไฟล์ JSON
 * แบ่งเป็นแท็บ: ทั่วไป / ฟีเจอร์ / การปรับปรุง (จำแท็บไว้ใน URL hash)
 */
import {
  DATA_COLLECTIONS,
  commitChanges,
  createDefaultState,
  loadData,
  onDataRefresh,
  state,
} from "../../src/core/store.js";
import { authReady } from "../../src/core/auth.js";
import { ACCOUNT_ROLES } from "../../src/accounting/constants.js";
import { findAccountForRole, formatAccountLabel, renderAccountOptions } from "../../src/accounting/accounts.js";
import { buildClosingLines, calculateClosingBalances } from "../../src/accounting/closing.js";
import {
  JOURNAL_ISSUE_TYPES,
  auditJournalEntries,
  isDateLocked,
  planDocumentNumberRepair,
} from "../../src/accounting/journal.js";
import { PAYMENT_METHODS, THAI_BANKS, getDefaultSupplierPayment } from "../../src/accounting/payment-methods.js";
import { sortEntriesByDate, upsertJournalEntry } from "../../src/accounting/posting.js";
import { planCreditSaleMerge } from "../../src/accounting/credit-sale-merge.js";
import { DEFAULT_CREDIT_DAYS } from "../../src/accounting/subledger.js";
import { notifyError, notifySuccess } from "../../src/components/notifications.js";
import { confirmDialog } from "../../src/components/dialogs.js";
import { getFileDateStamp } from "../../src/utils/date.js";
import { byId } from "../../src/utils/dom.js";
import { downloadJson } from "../../src/utils/download.js";
import { escapeHtml, formatDate, formatMoney, formatNumber } from "../../src/utils/format.js";
import { watchDocumentNumbers } from "../../src/components/document-number-alert.js";
import {
  isDocumentNumberRepairPending,
  onDocumentNumberRepairChange,
  runDocumentNumberRepair,
} from "../../src/components/document-number-repair-job.js";

const settingsForms = [byId("settings-form"), byId("settings-features-form")];
const supplierPaymentSelect = byId("settings-supplier-payment-method");
const supplierBankSelect = byId("settings-supplier-bank-name");

/** ค่าเริ่มต้นช่องทางชำระเงินของซัพพลายเออร์ใหม่ */
function renderSupplierPaymentFields() {
  const { paymentMethod, bankName } = getDefaultSupplierPayment(state.settings);
  supplierPaymentSelect.innerHTML = PAYMENT_METHODS
    .map((method) => `<option value="${method.value}">${escapeHtml(method.label)}</option>`).join("");
  const banks = bankName && !THAI_BANKS.includes(bankName) ? [...THAI_BANKS, bankName] : THAI_BANKS;
  supplierBankSelect.innerHTML = '<option value="">— เลือกธนาคาร —</option>'
    + banks.map((bank) => `<option value="${escapeHtml(bank)}">${escapeHtml(bank)}</option>`).join("");
  supplierPaymentSelect.value = paymentMethod;
  supplierBankSelect.value = bankName;
}
// เลือกธนาคาร → ช่องทางเป็น "โอนเข้าบัญชีธนาคาร" อัตโนมัติ
supplierBankSelect.addEventListener("change", () => {
  if (supplierBankSelect.value) supplierPaymentSelect.value = "transfer";
});
const closingDateInput = byId("close-date");
const backupMessage = byId("backup-msg");
const backupFileInput = byId("backup-import");

/** เวอร์ชันของรูปแบบไฟล์สำรองข้อมูล */
const BACKUP_FORMAT_VERSION = 2;

/* ------------------------------------------------------------------ */
/* การแสดงผล                                                            */
/* ------------------------------------------------------------------ */

/** ช่องเลือกบัญชีของแต่ละบทบาท พร้อมบอกบัญชีที่ระบบจะเลือกให้ถ้าเว้นว่าง */
function renderAccountRoleFields() {
  const configuredAccounts = state.settings.accountMap || {};
  byId("settings-account-map").innerHTML = Object.entries(ACCOUNT_ROLES).map(([role, roleConfig]) => {
    const resolvedAccount = findAccountForRole(role);
    let hint = "";
    if (!configuredAccounts[role]) hint = resolvedAccount ? `อัตโนมัติ: ${formatAccountLabel(resolvedAccount)}` : "ไม่พบบัญชีที่เหมาะสม";
    return `<label class="field">
      <span>${roleConfig.label}</span>
      <select data-role="${role}">${renderAccountOptions(configuredAccounts[role] || "", "— เลือกอัตโนมัติ —")}</select>
      <span class="hint-text">${hint}</span>
    </label>`;
  }).join("");
}

function renderLockStatus() {
  const lockDate = state.settings.lockDate;
  byId("lock-status").innerHTML = lockDate
    ? `<span class="badge warning dot">ล็อกถึง ${formatDate(lockDate)}</span>`
    : '<span class="badge">ยังไม่ล็อกงวด</span>';
  byId("lock-date").value = lockDate || "";
}

/** ตัวอย่างยอดที่จะปิด เมื่อเลือกวันที่ปิดบัญชี */
function renderClosingPreview() {
  const previewElement = byId("close-preview");
  const closingDate = closingDateInput.value;
  if (!closingDate) {
    previewElement.textContent = "เลือกวันที่สิ้นงวดเพื่อดูยอดที่จะปิด";
    return;
  }
  const { balances, netProfit } = calculateClosingBalances(state.accounts, state.entries, closingDate);
  if (!balances.length) {
    previewElement.textContent = "ไม่มียอดรายได้/ค่าใช้จ่ายคงค้างให้ปิด (อาจปิดบัญชีไปแล้ว)";
    return;
  }
  const retainedEarningsAccount = findAccountForRole("retained");
  const destination = retainedEarningsAccount
    ? formatAccountLabel(retainedEarningsAccount)
    : '<span class="unbalanced">ยังไม่มีบัญชีกำไรสะสม</span>';
  previewElement.innerHTML = `ปิด ${formatNumber(balances.length)} บัญชี · ${netProfit >= 0 ? "กำไร" : "ขาดทุน"}สุทธิ <strong>${formatMoney(Math.abs(netProfit))}</strong> โอนเข้า ${destination}`;
}

function renderDataCounts() {
  const counts = [
    ["ผังบัญชี", state.accounts.length],
    ["รายการบันทึก", state.entries.length],
    ["ลูกค้า (ทะเบียน)", state.customers.length],
    ["เจ้าหนี้ (ทะเบียน)", state.suppliers.length],
    ["รายชื่อจากไฟล์", state.customerNames.length],
    ["ลูกหนี้", state.receivables.length],
    ["เจ้าหนี้", state.payables.length],
    ["คำอธิบายอัตโนมัติ", state.autoDesc.length],
    ["ต้นทุน/ขาย", state.customerCosts.length],
    ["เอกสารรับเข้า", state.incomingDocs.length],
  ];
  byId("settings-stats").innerHTML = counts
    .map(([label, count]) => `<div><small>${label}</small><strong>${formatNumber(count)}</strong></div>`)
    .join("");
}

function renderSettingsPage() {
  const { settings } = state;
  byId("settings-company").value = settings.company || "";
  byId("settings-tax-id").value = settings.taxId || "";
  byId("settings-period-start").value = settings.periodStart || "";
  byId("settings-period-end").value = settings.periodEnd || "";
  byId("settings-currency").value = settings.currency || "THB";
  byId("settings-note").value = settings.note || "";
  byId("settings-vat-rate").value = settings.vatRate ?? 7;
  byId("settings-credit-days").value = settings.creditDays ?? DEFAULT_CREDIT_DAYS;
  byId("settings-journal-account-search").checked = Boolean(settings.journalAccountSearch);
  byId("settings-journal-party-list-on-focus").checked = settings.journalPartyListOnFocus !== false;
  byId("settings-journal-due-date-required").checked = settings.journalDueDateRequired !== false;
  if (!closingDateInput.value) closingDateInput.value = settings.periodEnd || "";
  renderAccountRoleFields();
  renderSupplierPaymentFields();
  renderLockStatus();
  renderClosingPreview();
  renderDataCounts();
  renderDocumentNumberRepair();
  renderCreditSaleMerge();
  const hasRepairIssues = getDocumentNumberPlan().changedCount > 0;
  if (journalAudit && (journalAudit.entries !== state.entries || journalAudit.accounts !== state.accounts)) runJournalAudit();
  else if (!journalAudit && hasRepairIssues) runJournalAudit();
}

/**
 * บันทึกเฉพาะฟิลด์ที่เปลี่ยนใน settings
 * @param {Partial<typeof state.settings>} settingsChanges
 * @param {string} successMessage
 */
async function saveSettings(settingsChanges, successMessage) {
  const isSaved = await commitChanges({ settings: { ...state.settings, ...settingsChanges } });
  renderSettingsPage();
  if (isSaved) notifySuccess(successMessage);
  return isSaved;
}

/* ------------------------------------------------------------------ */
/* ข้อมูลกิจการ / งวดบัญชี / บัญชีลงอัตโนมัติ                              */
/* ------------------------------------------------------------------ */

async function handleSettingsSubmit(event) {
  event.preventDefault();
  const periodStart = byId("settings-period-start").value;
  const periodEnd = byId("settings-period-end").value;
  if (periodStart && periodEnd && periodStart > periodEnd) {
    notifyError("วันที่เริ่มต้นงวดต้องไม่มากกว่าวันที่สิ้นสุด");
    return;
  }

  const supplierPaymentMethod = supplierPaymentSelect.value;
  if (supplierPaymentMethod === "transfer" && !supplierBankSelect.value) {
    notifyError("ค่าเริ่มต้นซัพพลายเออร์: กรุณาเลือกธนาคาร");
    return;
  }

  // เก็บเฉพาะบทบาทที่ผู้ใช้เลือกบัญชีเอง (ที่เว้นว่าง = ให้ระบบเลือกอัตโนมัติ)
  const accountMap = {};
  byId("settings-account-map").querySelectorAll("[data-role]").forEach((select) => {
    if (select.value) accountMap[select.dataset.role] = select.value;
  });

  await saveSettings({
    company: byId("settings-company").value.trim(),
    taxId: byId("settings-tax-id").value.trim(),
    periodStart,
    periodEnd,
    currency: byId("settings-currency").value.trim() || "THB",
    note: byId("settings-note").value.trim(),
    vatRate: Number(byId("settings-vat-rate").value) || 0,
    creditDays: Math.max(0, Math.round(Number(byId("settings-credit-days").value) || 0)),
    accountMap,
    supplierPaymentMethod,
    supplierBankName: supplierPaymentMethod === "transfer" ? supplierBankSelect.value : "",
  }, "บันทึกการตั้งค่าเรียบร้อย");
}

/* ------------------------------------------------------------------ */
/* ปิดงวดบัญชีและล็อกงวด                                                 */
/* ------------------------------------------------------------------ */

async function createClosingEntry() {
  const closingDate = closingDateInput.value;
  if (!closingDate) {
    notifyError("เลือกวันที่ปิดบัญชี");
    return;
  }
  if (isDateLocked(closingDate)) {
    notifyError("วันที่นี้อยู่ในงวดที่ล็อกแล้ว ปลดล็อกก่อนหากต้องการปิดบัญชีใหม่");
    return;
  }
  const retainedEarningsAccount = findAccountForRole("retained");
  if (!retainedEarningsAccount) {
    notifyError("ยังไม่มีบัญชีกำไรสะสม (ประเภทส่วนของเจ้าของ) — เพิ่มในผังบัญชีหรือกำหนดในหัวข้อบัญชีสำหรับลงบัญชีอัตโนมัติ");
    return;
  }
  const { balances, netProfit } = calculateClosingBalances(state.accounts, state.entries, closingDate);
  if (!balances.length) {
    notifyError("ไม่มียอดรายได้/ค่าใช้จ่ายให้ปิด");
    return;
  }

  const shouldLockAfterClosing = byId("close-lock").checked;
  const confirmMessage = `สร้างรายการปิดบัญชี ณ วันที่ ${formatDate(closingDate)}: ปิด ${balances.length} บัญชี `
    + `${netProfit >= 0 ? "กำไร" : "ขาดทุน"}สุทธิ ${formatMoney(Math.abs(netProfit))} โอนเข้า ${formatAccountLabel(retainedEarningsAccount)}`
    + `${shouldLockAfterClosing ? " และล็อกงวดถึงวันที่นี้" : ""}?`;
  if (!(await confirmDialog(confirmMessage, { title: "ปิดงวดบัญชี", confirmText: "ปิดบัญชี", tone: "primary" }))) return;

  const entries = state.entries.slice();
  const closingEntryId = upsertJournalEntry(entries, {
    date: closingDate,
    desc: `ปิดบัญชีรายได้และค่าใช้จ่ายเข้ากำไรสะสม ณ ${formatDate(closingDate)}`,
    lines: buildClosingLines(balances, netProfit, retainedEarningsAccount.id),
    source: { type: "closing", id: closingDate },
  });
  const closingEntry = entries.find((entry) => entry.id === closingEntryId);
  closingEntry.kind = "closing";

  const changes = { entries: sortEntriesByDate(entries) };
  if (shouldLockAfterClosing) changes.settings = { ...state.settings, lockDate: closingDate };
  const isSaved = await commitChanges(changes);
  renderSettingsPage();
  if (isSaved) {
    notifySuccess(`สร้างรายการปิดบัญชี ${closingEntry.docNo} เรียบร้อย${shouldLockAfterClosing ? " และล็อกงวดแล้ว" : ""}`);
  }
}

async function lockPeriod() {
  const lockDate = byId("lock-date").value;
  if (!lockDate) {
    notifyError("เลือกวันที่ล็อก");
    return;
  }
  const confirmed = await confirmDialog(
    `ล็อกรายการทั้งหมดที่ลงวันที่ถึง ${formatDate(lockDate)}? รายการในช่วงนี้จะแก้ไข/ลบ/เพิ่มไม่ได้`,
    { title: "ล็อกงวดบัญชี", confirmText: "ล็อก", tone: "primary" },
  );
  if (confirmed) await saveSettings({ lockDate }, `ล็อกงวดถึง ${formatDate(lockDate)} แล้ว`);
}

async function unlockPeriod() {
  if (!state.settings.lockDate) return;
  if (!(await confirmDialog("ปลดล็อกงวดบัญชี? รายการในงวดที่ปิดแล้วจะแก้ไขได้อีกครั้ง"))) return;
  await saveSettings({ lockDate: "" }, "ปลดล็อกงวดบัญชีแล้ว");
}

/* ------------------------------------------------------------------ */
/* ซ่อมแซมลำดับเลขที่เอกสาร                                              */
/* ------------------------------------------------------------------ */

/** ผลตรวจล่าสุด — คำนวณใหม่เฉพาะเมื่อรายการหรือวันที่ปิดงวดเปลี่ยน (รายการมีหลายหมื่น) */
let documentNumberCheck = { entries: null, accounts: null, lockDate: null, plan: null };
function getDocumentNumberPlan() {
  const lockDate = state.settings.lockDate || "";
  if (documentNumberCheck.entries !== state.entries || documentNumberCheck.accounts !== state.accounts
    || documentNumberCheck.lockDate !== lockDate) {
    documentNumberCheck = { entries: state.entries, accounts: state.accounts, lockDate, plan: planDocumentNumberRepair(state.entries) };
  }
  return documentNumberCheck.plan;
}

/** กำลังซ่อมแซมอยู่ → ไม่วาดการ์ดทับตัวเลขที่กำลังนับถอยหลัง */
let isRepairing = false;
/** นับถอยหลังให้จบภายในราว ๆ นี้ (มิลลิวินาที) — ลดทีละ 1 เสมอ รายการเยอะ = ตัวเลขวิ่งเร็วขึ้น */
const REPAIR_COUNTDOWN_MS = 2500;
const REPAIR_IN_PROGRESS_TEXT = "กำลังซ่อมแซมเลขที่เอกสาร — ไปหน้าอื่นได้ ระบบจะซ่อมแซมต่อจนเสร็จ แต่ระหว่างนี้ทุกหน้ายังบันทึกไม่ได้";

/** ป้าย "ต้องซ่อมแซม N รายการ" มุมขวาบนของการ์ด */
function renderRepairStatusBadge(remainingCount) {
  byId("repair-status").innerHTML = `<span class="badge warning dot">ต้องซ่อมแซม ${formatNumber(remainingCount)} รายการ</span>`;
}

/**
 * นับถอยหลังตัวเลขบนป้ายทีละ 1 จาก totalCount ถึง 0
 * @param {number} totalCount
 * @returns {Promise<void>} resolve เมื่อถึง 0
 */
function countDownRepairStatus(totalCount) {
  return new Promise((resolve) => {
    const startTime = performance.now();
    let remainingCount = totalCount;
    const tick = (now) => {
      // ควรเหลือเท่าไรตามเวลาที่ผ่านไป แต่แต่ละรอบลดลงได้ทีละ 1 เท่านั้น (ไม่ข้ามตัวเลข)
      const targetCount = Math.max(0, Math.ceil(totalCount * (1 - (now - startTime) / REPAIR_COUNTDOWN_MS)));
      while (remainingCount > targetCount) {
        remainingCount -= 1;
        renderRepairStatusBadge(remainingCount);
      }
      if (remainingCount <= 0) resolve();
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

/** สถานะเลขที่เอกสาร: ไม่มีเลขที่ / ข้ามเลข / ไม่เรียงตามวันที่ / ปีเดือนไม่ตรงกับวันที่ / เลขซ้ำ */
function renderDocumentNumberRepair() {
  if (isRepairing) return;
  const repairButton = byId("doc-number-repair");
  // กดซ่อมแซมจากหน้าอื่น/ก่อนเปลี่ยนหน้า และยังทำไม่เสร็จ
  if (isDocumentNumberRepairPending()) {
    repairButton.disabled = true;
    byId("repair-status").innerHTML = '<span class="badge warning dot">กำลังซ่อมแซม…</span>';
    byId("repair-detail").textContent = REPAIR_IN_PROGRESS_TEXT;
    return;
  }
  const plan = getDocumentNumberPlan();
  repairButton.disabled = !plan.changedCount;
  if (!plan.changedCount) {
    byId("repair-status").innerHTML = '<span class="badge success dot">เรียงถูกต้องแล้ว</span>';
    byId("repair-detail").textContent = "เลขที่เอกสารทุกรายการเรียงตามวันที่และต่อเนื่องแล้ว ไม่ต้องซ่อมแซม";
    return;
  }
  const missingCount = state.entries.filter((entry) => !entry.docNo).length;
  renderRepairStatusBadge(plan.changedCount);
  byId("repair-detail").textContent = [
    `${formatNumber(plan.changedCount)} รายการใน ${formatNumber(plan.monthCount)} เดือน มีเลขที่เอกสารไม่เรียงตามวันที่หรือข้ามเลข`,
    missingCount ? `(รวมที่ยังไม่มีเลขที่ ${formatNumber(missingCount)} รายการ)` : "",
  ].filter(Boolean).join(" ");
}

/** เรียงเลขที่เอกสารใหม่ทุกเดือน (ที่ยังไม่ปิดงวด) ให้ตรงตามลำดับวันที่ */
async function repairDocumentNumbers() {
  const plan = getDocumentNumberPlan();
  if (!plan.changedCount) return;
  const message = [
    "เรียงเลขที่เอกสาร รหัสเอกสาร-ปีเดือน-ลำดับ (เช่น JV / CUS / SUB) ใหม่ให้ตรงตามวันที่ เริ่ม 0001 ทุกเดือน ไม่ข้ามเลข รันแยกตามรหัสเอกสาร",
    `• เปลี่ยนเลขที่ ${formatNumber(plan.changedCount)} รายการ ใน ${formatNumber(plan.monthCount)} เดือน`,
    plan.descriptionUpdates ? `• แก้เลขที่ที่อ้างถึงในคำอธิบาย ${formatNumber(plan.descriptionUpdates)} รายการ` : null,
    plan.skippedLockedMonths.length
      ? `• ไม่แตะเดือนที่ปิดงวดแล้ว: ${plan.skippedLockedMonths.map((month) => `${month.slice(4)}/${month.slice(0, 4)}`).join(", ")}`
      : null,
    "• รหัสเอกสารคิดใหม่ตามบัญชีบรรทัดที่ 1 ของแต่ละรายการ (เช่น JV ที่ควรเป็น CUS) · เลขที่ที่พิมพ์เองแบบอื่น คงเดิม",
    "",
    "เลขที่เดิมของรายการจะเปลี่ยน แนะนำให้ดาวน์โหลดไฟล์สำรองก่อน (การ์ดสำรอง / กู้คืนข้อมูล ด้านล่าง)",
    "หากเปิดหน้าสมุดรายวันค้างไว้ ควรบันทึกหรือล้างฟอร์มที่กำลังกรอกก่อน",
    "ระหว่างซ่อมแซมไปหน้าอื่นได้ แต่ทุกหน้าจะบันทึกไม่ได้จนกว่าจะซ่อมแซมเสร็จ",
  ].filter((line) => line !== null).join("\n");
  const confirmed = await confirmDialog(message, { title: "ซ่อมแซมลำดับเลขที่เอกสาร", confirmText: "ซ่อมแซม", tone: "primary" });
  if (!confirmed) return;

  // บันทึกให้เสร็จก่อน แล้วจึงนับถอยหลังจำนวนที่ซ่อมสำเร็จ
  // งานซ่อมแซมล็อกการบันทึกทุกหน้าไว้ ถ้าผู้ใช้เปลี่ยนหน้ากลางคัน หน้าถัดไปจะทำต่อจนเสร็จ
  isRepairing = true;
  byId("doc-number-repair").disabled = true;
  byId("repair-detail").textContent = REPAIR_IN_PROGRESS_TEXT;
  let result = { isSaved: false, changedCount: 0 };
  try {
    result = await runDocumentNumberRepair();
    if (result.isSaved && result.changedCount) await countDownRepairStatus(result.changedCount);
  } finally {
    isRepairing = false;
  }
  renderSettingsPage();
  if (result.isSaved) notifySuccess(`ซ่อมแซมเลขที่เอกสาร ${formatNumber(result.changedCount || plan.changedCount)} รายการเรียบร้อย`);
  else notifyError("ซ่อมแซมลำดับเลขที่เอกสารยังไม่สำเร็จ ระบบจะลองใหม่อัตโนมัติ (ระหว่างนี้ยังบันทึกไม่ได้)");
}

/* ------------------------------------------------------------------ */
/* รวมเอกสารขายเชื่อรายวัน (1 ลูกค้าต่อ 1 วัน = 1 เอกสาร)                    */
/* ------------------------------------------------------------------ */

let creditSaleMergeCheck = { entries: null, customerCosts: null, lockDate: null, plan: null };
function getCreditSaleMergePlan() {
  const lockDate = state.settings.lockDate || "";
  if (creditSaleMergeCheck.entries !== state.entries || creditSaleMergeCheck.customerCosts !== state.customerCosts
    || creditSaleMergeCheck.lockDate !== lockDate) {
    creditSaleMergeCheck = {
      entries: state.entries, customerCosts: state.customerCosts, lockDate,
      plan: planCreditSaleMerge(state.entries, state.customerCosts),
    };
  }
  return creditSaleMergeCheck.plan;
}

let isMergingCreditSales = false;

function renderCreditSaleMerge() {
  if (isMergingCreditSales) return;
  const plan = getCreditSaleMergePlan();
  const mergeButton = byId("credit-sale-merge");
  mergeButton.disabled = !plan.groupCount || isDocumentNumberRepairPending();
  if (!plan.groupCount) {
    byId("credit-sale-merge-status").innerHTML = '<span class="badge success dot">รวมแล้ว</span>';
    byId("credit-sale-merge-detail").textContent = "ไม่มีลูกค้าที่มีเอกสารขายเชื่อหลายใบในวันเดียวกัน";
    return;
  }
  byId("credit-sale-merge-status").innerHTML = `<span class="badge warning dot">รวมได้ ${formatNumber(plan.groupCount)} เอกสาร</span>`;
  byId("credit-sale-merge-detail").textContent = [
    `${formatNumber(plan.groupCount + plan.removedCount)} รายการ จะรวมเหลือ ${formatNumber(plan.groupCount)} เอกสาร (ลูกค้า + วันที่)`,
    plan.skippedLockedCount ? `· ไม่แตะ ${formatNumber(plan.skippedLockedCount)} รายการในงวดที่ปิดแล้ว` : "",
  ].filter(Boolean).join(" ");
}

async function mergeCreditSales() {
  const plan = getCreditSaleMergePlan();
  if (!plan.groupCount) return;
  const message = [
    "รวมรายการขายเชื่อที่นำเข้าจากไฟล์ ให้ลูกค้าเดียวกันในวันเดียวกันเหลือเอกสารเดียว",
    `• ${formatNumber(plan.groupCount + plan.removedCount)} รายการ → ${formatNumber(plan.groupCount)} เอกสาร (ลดลง ${formatNumber(plan.removedCount)} รายการ)`,
    "• ยอดลูกหนี้ รายได้ ต้นทุนขาย และสินค้าคงเหลือ รวมกันในเอกสารเดียว — ยอดรวมในงบไม่เปลี่ยน",
    "• จากนั้นเรียงเลขที่เอกสารใหม่ให้ต่อเนื่อง (เลขที่เดิมจะเปลี่ยน)",
    "",
    "ย้อนกลับไม่ได้ แนะนำให้ดาวน์โหลดไฟล์สำรองก่อน (การ์ดสำรอง / กู้คืนข้อมูล ด้านล่าง)",
  ].join("\n");
  if (!(await confirmDialog(message, { title: "รวมเอกสารขายเชื่อรายวัน", confirmText: "รวมเอกสาร", tone: "primary" }))) return;

  isMergingCreditSales = true;
  byId("credit-sale-merge").disabled = true;
  byId("credit-sale-merge-detail").textContent = "กำลังรวมเอกสาร — อย่าปิดหรือเปลี่ยนหน้าจนกว่าจะเสร็จ";
  let isSaved = false;
  try {
    // วางแผนใหม่จากข้อมูลล่าสุด แล้วเรียงเลขที่ในการบันทึกครั้งเดียวกัน
    const freshPlan = planCreditSaleMerge(state.entries, state.customerCosts);
    const changes = { entries: planDocumentNumberRepair(freshPlan.entries).entries };
    if (freshPlan.customerCostsChanged) changes.customerCosts = freshPlan.customerCosts;
    isSaved = await commitChanges(changes);
  } finally {
    isMergingCreditSales = false;
  }
  renderSettingsPage();
  if (isSaved) notifySuccess(`รวมเอกสารขายเชื่อเรียบร้อย เหลือ ${formatNumber(plan.groupCount)} เอกสาร (ลดลง ${formatNumber(plan.removedCount)} รายการ)`);
  else notifyError("รวมเอกสารขายเชื่อไม่สำเร็จ ข้อมูลยังเหมือนเดิม");
}

/* ------------------------------------------------------------------ */
/* ตรวจสอบความผิดพลาด (เลขที่เอกสาร + ตัวรายการ) — อ่านอย่างเดียว           */
/* ------------------------------------------------------------------ */

/** แสดงในตารางไม่เกินเท่านี้ (รายการมีหลายหมื่น) — กรองตามประเภทเพื่อดูส่วนที่เหลือ */
const AUDIT_ROW_LIMIT = 500;
/** ผลตรวจล่าสุด (null = ยังไม่มีรายการต้องซ่อม) และประเภทที่กรองอยู่ ("" = ทั้งหมด) */
let journalAudit = null;
let journalAuditFilter = "";

function runJournalAudit() {
  journalAudit = { ...auditJournalEntries(state.entries, state.accounts), entries: state.entries, accounts: state.accounts };
  if (journalAuditFilter && !journalAudit.counts[journalAuditFilter]) journalAuditFilter = "";
  renderJournalAudit();
}

function renderJournalAudit() {
  const card = byId("journal-audit-card");
  card.hidden = !journalAudit;
  if (!journalAudit) return;
  const { issues, counts, checkedCount } = journalAudit;
  const hasIssues = issues.length > 0;
  byId("journal-audit-status").innerHTML = hasIssues
    ? `<span class="badge danger dot">พบ ${formatNumber(issues.length)} จุด</span>`
    : '<span class="badge success dot">ไม่พบความผิดพลาด</span>';
  byId("journal-audit-table-wrap").hidden = !hasIssues;

  const filterButton = (type, label, count, tone) => `<button type="button" class="badge ${tone} audit-filter" data-audit-type="${type}"
    aria-pressed="${journalAuditFilter === type}">${escapeHtml(label)} ${formatNumber(count)}</button>`;
  byId("journal-audit-summary").innerHTML = hasIssues
    ? [filterButton("", "ทั้งหมด", issues.length, ""),
      ...Object.entries(JOURNAL_ISSUE_TYPES)
        .filter(([type]) => counts[type])
        .map(([type, { label, tone }]) => filterButton(type, label, counts[type], tone))].join("")
    : "";

  const visibleIssues = journalAuditFilter ? issues.filter((issue) => issue.type === journalAuditFilter) : issues;
  byId("journal-audit-rows").innerHTML = visibleIssues.slice(0, AUDIT_ROW_LIMIT).map((issue) => {
    const { label, tone } = JOURNAL_ISSUE_TYPES[issue.type];
    const docCell = issue.docNo
      ? `<a href="../journal/journal.html?q=${encodeURIComponent(issue.docNo)}">${escapeHtml(issue.docNo)}</a>`
      : '<span class="muted">—</span>';
    const lockedTag = issue.isLocked ? ' <span class="badge">ปิดงวดแล้ว</span>' : "";
    return `<tr><td><span class="badge ${tone}">${escapeHtml(label)}</span></td><td>${docCell}</td>
      <td>${issue.type === "skipped" ? "" : escapeHtml(issue.date ? formatDate(issue.date) : "")}</td>
      <td>${escapeHtml(issue.detail)}${lockedTag}</td></tr>`;
  }).join("");

  byId("journal-audit-meta").textContent = [
    `ตรวจ ${formatNumber(checkedCount)} รายการ`,
    visibleIssues.length > AUDIT_ROW_LIMIT ? `แสดง ${formatNumber(AUDIT_ROW_LIMIT)} จาก ${formatNumber(visibleIssues.length)} จุด (กดประเภทด้านบนเพื่อกรอง)` : "",
  ].filter(Boolean).join(" · ");
}

byId("journal-audit-summary").addEventListener("click", (event) => {
  const button = event.target.closest("[data-audit-type]");
  if (!button) return;
  journalAuditFilter = button.dataset.auditType;
  renderJournalAudit();
});

/* ------------------------------------------------------------------ */
/* แท็บ: ทั่วไป / ฟีเจอร์ / การปรับปรุง                                     */
/* ------------------------------------------------------------------ */

const settingsTabs = [...document.querySelectorAll(".settings-tabs [role=tab]")];
const DEFAULT_TAB = "general";

/** @param {string} tabName @param {{ focus?: boolean }} [options] */
function selectTab(tabName, { focus = false } = {}) {
  const activeTab = settingsTabs.find((tab) => tab.dataset.tab === tabName) || settingsTabs[0];
  settingsTabs.forEach((tab) => {
    const isActive = tab === activeTab;
    tab.setAttribute("aria-selected", String(isActive));
    tab.tabIndex = isActive ? 0 : -1;
    byId(tab.getAttribute("aria-controls")).hidden = !isActive;
  });
  if (focus) activeTab.focus();
  const hash = activeTab.dataset.tab === DEFAULT_TAB ? "" : `#${activeTab.dataset.tab}`;
  if (location.hash !== hash) history.replaceState(null, "", `${location.pathname}${location.search}${hash}`);
}

settingsTabs.forEach((tab, index) => {
  tab.addEventListener("click", () => selectTab(tab.dataset.tab));
  // ลูกศรซ้าย/ขวา Home/End สลับแท็บ (ตามแบบแผน tablist)
  tab.addEventListener("keydown", (event) => {
    const lastIndex = settingsTabs.length - 1;
    const nextIndex = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: lastIndex }[event.key];
    if (nextIndex === undefined) return;
    event.preventDefault();
    selectTab(settingsTabs[(nextIndex + settingsTabs.length) % settingsTabs.length].dataset.tab, { focus: true });
  });
});
selectTab(location.hash.slice(1) || DEFAULT_TAB);
window.addEventListener("hashchange", () => selectTab(location.hash.slice(1) || DEFAULT_TAB));

/* ------------------------------------------------------------------ */
/* สำรองและกู้คืนข้อมูล                                                   */
/* ------------------------------------------------------------------ */

function downloadBackup() {
  downloadJson(`accounting-backup-${getFileDateStamp()}.json`, {
    exportedAt: new Date().toISOString(),
    version: BACKUP_FORMAT_VERSION,
    data: state,
  });
  backupMessage.textContent = "ดาวน์โหลดไฟล์สำรองข้อมูลเรียบร้อย";
  notifySuccess("สำรองข้อมูลเรียบร้อย");
}

async function restoreBackup() {
  const backupFile = backupFileInput.files[0];
  if (!backupFile) return;
  try {
    if (!(await confirmDialog(`กู้คืนข้อมูลจากไฟล์ "${backupFile.name}"? ข้อมูลปัจจุบันจะถูกเขียนทับทั้งหมด`))) return;

    const parsedFile = JSON.parse(await backupFile.text());
    // รองรับทั้งไฟล์แบบมี { data: ... } และไฟล์รุ่นเก่าที่เก็บข้อมูลไว้ชั้นบนสุด
    const backupData = parsedFile && parsedFile.data ? parsedFile.data : parsedFile;
    if (!backupData || !Array.isArray(backupData.accounts)) throw new Error("ไฟล์ไม่ใช่ไฟล์สำรองของระบบนี้");

    // แทนที่ข้อมูลทั้งหมด: ชุดข้อมูลที่ไม่มีในไฟล์จะกลายเป็นค่าว่าง
    const restoredState = { ...createDefaultState(), ...backupData };
    const isSaved = await commitChanges(restoredState, [...DATA_COLLECTIONS, "settings", "importFiles"]);
    renderSettingsPage();
    if (!isSaved) {
      backupMessage.textContent = "กู้คืนไม่สำเร็จ: บันทึกข้อมูลไม่ผ่าน";
      return;
    }
    backupMessage.textContent = `กู้คืนข้อมูลเรียบร้อย (${formatNumber(state.accounts.length)} บัญชี, ${formatNumber(state.entries.length)} รายการ)`;
    notifySuccess("กู้คืนข้อมูลเรียบร้อย");
  } catch (error) {
    console.error(error);
    backupMessage.textContent = `กู้คืนไม่สำเร็จ: ${error.message || error}`;
    notifyError("กู้คืนข้อมูลไม่สำเร็จ");
  } finally {
    backupFileInput.value = "";
  }
}

/* ------------------------------------------------------------------ */
/* ผูกอีเวนต์                                                           */
/* ------------------------------------------------------------------ */

settingsForms.forEach((form) => form.addEventListener("submit", handleSettingsSubmit));
// สวิตช์ "พิมพ์ค้นหาบัญชีในสมุดรายวัน": บันทึกทันทีที่กด (หน้าสมุดรายวันที่เปิดอยู่จะเปลี่ยนตามทันที)
byId("settings-journal-account-search").addEventListener("change", (event) => {
  const isEnabled = event.target.checked;
  saveSettings({ journalAccountSearch: isEnabled }, isEnabled
    ? "เปิดการพิมพ์ค้นหาบัญชีในสมุดรายวันแล้ว"
    : "ปิดการพิมพ์ค้นหาบัญชีในสมุดรายวันแล้ว (เลือกจากรายการอย่างเดียว)");
});
// สวิตช์ "แสดงรายการชื่อลูกค้าทันทีเมื่อคลิกช่อง": บันทึกทันทีที่กด
byId("settings-journal-party-list-on-focus").addEventListener("change", (event) => {
  const isEnabled = event.target.checked;
  saveSettings({ journalPartyListOnFocus: isEnabled }, isEnabled
    ? "เปิดแล้ว: คลิกช่องชื่อลูกค้าแล้วรายการขึ้นทันที"
    : "ปิดแล้ว: รายการชื่อลูกค้าขึ้นเมื่อเริ่มพิมพ์");
});
byId("settings-journal-due-date-required").addEventListener("change", (event) => {
  const isRequired = event.target.checked;
  saveSettings({ journalDueDateRequired: isRequired }, isRequired
    ? "บังคับกรอกวันครบกำหนดแล้ว"
    : "ไม่บังคับกรอกวันครบกำหนดแล้ว");
});
closingDateInput.addEventListener("change", renderClosingPreview);
byId("close-run").addEventListener("click", createClosingEntry);
byId("lock-save").addEventListener("click", lockPeriod);
byId("lock-clear").addEventListener("click", unlockPeriod);
byId("doc-number-repair").addEventListener("click", repairDocumentNumbers);
byId("credit-sale-merge").addEventListener("click", mergeCreditSales);
byId("backup-export").addEventListener("click", downloadBackup);
backupFileInput.addEventListener("change", restoreBackup);

if (await loadData()) {
  watchDocumentNumbers();
  renderSettingsPage();
  onDataRefresh(renderSettingsPage);
  // ซ่อมแซมที่ค้างไว้ทำต่อเสร็จ (ในหน้านี้หรือแท็บอื่น) → วาดการ์ดใหม่
  onDocumentNumberRepairChange(renderSettingsPage);
  const currentUser = await authReady;
  if (currentUser) byId("settings-user").textContent = `เข้าสู่ระบบเป็น ${currentUser.email || ""}`;
}
