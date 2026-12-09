export const TIME_ZONE = 'Asia/Tehran';

const formatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: TIME_ZONE,
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit',
  hourCycle: 'h23',
});

export function currentSlot(now = Date.now()) {
  const { year, month, day, hour } = Object.fromEntries(
    formatter.formatToParts(now).map(({ type, value }) => [type, value]),
  );
  const slotHour = String(Math.floor(Number(hour) / 8) * 8).padStart(2, '0');
  return `${year}-${month}-${day} ${slotHour}:00`;
}

export function nextSlot(now = Date.now()) {
  const current = currentSlot(now);
  // Search by epoch minutes so the same timezone rules determine both slots.
  for (let time = Math.floor(now / 60_000) * 60_000 + 60_000; ; time += 60_000) {
    const slot = currentSlot(time);
    if (slot !== current) return { slot, time };
  }
}
