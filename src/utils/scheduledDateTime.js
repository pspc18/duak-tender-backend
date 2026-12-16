function toMysqlDateTime(value) {
  if (!value) return null;
  const text = String(value).trim();
  if (!text) return null;

  // If already in 'YYYY-MM-DD HH:mm:ss' or 'YYYY-MM-DD HH:mm' or 'YYYY-MM-DDTHH:mm' without timezone offset
  const mysqlMatch = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/);
  if (mysqlMatch && !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) {
    const [, y, mo, d, h = '00', mi = '00', s = '00'] = mysqlMatch;
    return `${y}-${mo}-${d} ${h}:${mi}:${s}`;
  }

  // If ISO string with timezone
  const dt = new Date(text);
  if (Number.isNaN(dt.getTime())) {
    const error = new Error('Enter a valid follow-up date and time');
    error.status = 422;
    throw error;
  }

  // Convert to Indian Standard Time (Asia/Kolkata) format YYYY-MM-DD HH:mm:ss
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = formatter.formatToParts(dt);
  const getPart = (type) => parts.find((p) => p.type === type)?.value || '00';
  return `${getPart('year')}-${getPart('month')}-${getPart('day')} ${getPart('hour')}:${getPart('minute')}:${getPart('second')}`;
}

module.exports = { toMysqlDateTime, toMysqlUtc: toMysqlDateTime };
