export interface EnvironmentComparisonBase {
  environmentId: string;
  environmentKey: string;
  environmentName: string;
}

export interface ConfiguredEnvironmentComparison extends EnvironmentComparisonBase {
  configured: true;
  enabled: boolean;
  defaultValue: boolean;
}

export interface UnconfiguredEnvironmentComparison extends EnvironmentComparisonBase {
  configured: false;
}

export type EnvironmentConfigurationComparison =
  ConfiguredEnvironmentComparison | UnconfiguredEnvironmentComparison;

export interface ConfigurationDifference {
  values: Record<string, boolean>;
  note: string;
}

export interface FlagConfigurationDifferences {
  enabled?: ConfigurationDifference;
  defaultValue?: ConfigurationDifference;
}

export interface FlagConfigurationComparison {
  flagKey: string;
  flagName: string;
  environments: EnvironmentConfigurationComparison[];
  differences?: FlagConfigurationDifferences;
}

export interface ConfigurationComparisonResponse {
  projectId: string;
  comparisonMode: 'across-environments';
  results: FlagConfigurationComparison[];
}
