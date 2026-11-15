export type DependencyStatus = 'connected' | 'unavailable';
export type HealthDependencies = {
  redis: DependencyStatus;
  r2?: DependencyStatus;
  postgres?: DependencyStatus;
};
export type DependencyChecks = {
  redis: boolean;
  r2?: boolean;
  postgres?: boolean;
};
