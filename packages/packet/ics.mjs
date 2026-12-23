// RFC 5545 client-side .ics calendar event generator for scheme deadlines.
function escapeICS(text) {
  return String(text)
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n');
}

// RFC 5545 3.1: a content line is at most 75 octets, a folded line continues
// after CRLF and one space, and a UTF-8 character is never split in half.
const encoder = new TextEncoder();

function foldLine(line) {
  const parts = [];
  let current = '';
  let octets = 0;
  for (const char of line) {
    const size = encoder.encode(char).length;
    // Continuation lines carry the leading space, so they hold one octet less.
    const limit = parts.length === 0 ? 75 : 74;
    if (octets + size > limit) {
      parts.push(current);
      current = char;
      octets = size;
    } else {
      current += char;
      octets += size;
    }
  }
  parts.push(current);
  return parts.join('\r\n ');
}

function toICSDate(utcMs) {
  return new Date(utcMs).toISOString().slice(0, 10).replace(/-/g, '');
}

function parseDateISO(dateISO) {
  const dt = String(dateISO).replace(/-/g, '');
  if (!/^\d{8}$/.test(dt)) {
    throw new Error(`Invalid ISO date: ${dateISO}`);
  }
  const y = Number(dt.slice(0, 4));
  const m = Number(dt.slice(4, 6));
  const d = Number(dt.slice(6, 8));
  const t = Date.UTC(y, m - 1, d);
  const date = new Date(t);
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) {
    throw new Error(`Invalid ISO date: ${dateISO}`);
  }
  return t;
}

export function buildDeadlineICS({ uid, summary, description, dateISO, reminderDaysBefore }) {
  const startMs = parseDateISO(dateISO);
  const dt = toICSDate(startMs);
  const dtEnd = toICSDate(startMs + 86400000);
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Kenri//Application Packet//EN',
    'BEGIN:VEVENT',
    `UID:${escapeICS(uid)}`,
    `DTSTAMP:${dt}T000000Z`,
    `DTSTART;VALUE=DATE:${dt}`,
    `DTEND;VALUE=DATE:${dtEnd}`,
    `SUMMARY:${escapeICS(summary)}`,
    `DESCRIPTION:${escapeICS(description)}`,
  ];
  if (reminderDaysBefore !== undefined) {
    if (!Number.isInteger(reminderDaysBefore) || reminderDaysBefore < 0) {
      throw new Error(`Invalid reminderDaysBefore: ${reminderDaysBefore}`);
    }
    lines.push('BEGIN:VALARM', `TRIGGER:-P${reminderDaysBefore}D`, 'ACTION:DISPLAY', 'DESCRIPTION:Reminder', 'END:VALARM');
  }
  lines.push('END:VEVENT', 'END:VCALENDAR', '');
  return lines.map(foldLine).join('\r\n');
}
