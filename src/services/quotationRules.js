function getSolarPvModuleQuantity(approvedCapacity) {
  const capacity = Number(approvedCapacity);
  if (!Number.isFinite(capacity) || capacity <= 0) return 0;

  // Business-approved quotation slabs. Keep this rule independent of the
  // selected DOCX template so every quotation renderer returns the same qty.
  if (capacity <= 1.1) return 2;
  if (capacity <= 2) return 4;
  if (capacity <= 3) return 6;
  if (capacity <= 4) return 8;
  if (capacity <= 5) return 10;

  // Larger, uncommon capacities remain safe instead of showing a stale value.
  return Math.ceil((capacity * 1000) / 550);
}

module.exports = { getSolarPvModuleQuantity };
