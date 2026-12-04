import { resolveMonitoringCapacityLimits } from './monitoring-capacity-limit-provider';

describe('monitoring capacity limits', () => {
  it('defaults to eight enabled sources per interest', () => {
    expect(resolveMonitoringCapacityLimits({}).maxEnabledSourcesPerInterest).toBe(8);
  });

  it.each(['3', '12'])('preserves an explicit positive source limit %s', (value) => {
    expect(resolveMonitoringCapacityLimits({
      MONITORING_MAX_ENABLED_SOURCES_PER_INTEREST: value,
    }).maxEnabledSourcesPerInterest).toBe(Number(value));
  });

  it.each(['0', '-1', '1.5', 'invalid'])('falls back to eight for invalid limit %s', (value) => {
    expect(resolveMonitoringCapacityLimits({
      MONITORING_MAX_ENABLED_SOURCES_PER_INTEREST: value,
    }).maxEnabledSourcesPerInterest).toBe(8);
  });
});
