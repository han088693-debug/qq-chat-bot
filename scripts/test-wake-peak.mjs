import assert from 'node:assert/strict';
import {
  normalizePeakSchedule,
  peakWindowActive,
  scheduleEntryForGroup,
  scheduleProbabilityForGroup,
  hasScheduleProbabilityForGroup
} from '../src/wake-peak.js';

const at = (h, m) => new Date(2026, 0, 1, h, m, 0, 0);
const schedule = normalizePeakSchedule({
  enabled: true,
  peak: { start: '09:00', end: '18:00' },
  groups: {
    '100107': { peak: 0.125, valley: 0.25 },
    'group:100109': { peak: 12.5, valley: 50 }
  }
});

assert.equal(peakWindowActive(schedule, at(8, 59)), false);
assert.equal(peakWindowActive(schedule, at(9, 0)), true);
assert.equal(peakWindowActive(schedule, at(17, 59)), true);
assert.equal(peakWindowActive(schedule, at(18, 0)), false);
assert.equal(scheduleProbabilityForGroup(schedule, 'group:100107', at(10, 0)), 0.125);
assert.equal(scheduleProbabilityForGroup(schedule, 'group:100107', at(20, 0)), 0.25);
assert.equal(scheduleProbabilityForGroup(schedule, 'private:1', at(10, 0)), null);
assert.equal(scheduleProbabilityForGroup(schedule, 'group:404', at(10, 0)), null);
assert.equal(hasScheduleProbabilityForGroup(schedule, 'group:100109'), true);
assert.equal(scheduleEntryForGroup(schedule, 'group:100109').peak, 1);

const overnight = normalizePeakSchedule({ enabled: true, peak: { start: '22:00', end: '06:00' }, groups: { '1': { peak: 1, valley: 0 } } });
assert.equal(peakWindowActive(overnight, at(23, 0)), true);
assert.equal(peakWindowActive(overnight, at(5, 59)), true);
assert.equal(peakWindowActive(overnight, at(12, 0)), false);
assert.equal(peakWindowActive(normalizePeakSchedule({ enabled: true, peak: { start: '09:00', end: '09:00' } }), at(9, 0)), false);
assert.equal(peakWindowActive(normalizePeakSchedule({ enabled: false }), at(10, 0)), false);
assert.equal(normalizePeakSchedule({ enabled: true, peak: { start: '99:99', end: 'x' } }).peak.start, '09:00');
assert.deepEqual(Object.keys(normalizePeakSchedule({ enabled: true, groups: { '1': { peak: 1 } } }).groups), ['1']);
assert.equal(normalizePeakSchedule({ enabled: true, groups: {} }).groups['1'], undefined);
console.log('wake-peak tests: ok');
