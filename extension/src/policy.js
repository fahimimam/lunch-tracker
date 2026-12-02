// Mirror of contract/policy.json and contract/states.json.
// extension/test/contract.test.js fails if these drift from the JSON,
// so edit the JSON first, then copy the values here.

export const POLICY = Object.freeze({
  thresholdMinutes: 405,
  weekendDays: Object.freeze([5, 6]), // Date#getDay(): 0=Sun … 6=Sat
  defaultTimezone: 'Asia/Dhaka',
  futureSlackMinutes: 15,
});

export const STATUS = Object.freeze({
  NotClockedIn: 'NotClockedIn',
  ClockedIn: 'ClockedIn',
  Eligible: 'Eligible',
  ClockedOut: 'ClockedOut',
  OnLeave: 'OnLeave',
  Weekend: 'Weekend',
});

// Highest priority first.
export const SOURCES = Object.freeze(['hrms', 'manual', 'auto']);

export const THRESHOLD_MS = POLICY.thresholdMinutes * 60 * 1000;
export const FUTURE_SLACK_MS = POLICY.futureSlackMinutes * 60 * 1000;
