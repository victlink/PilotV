export type SettingsMenuKey =
  | 'general'
  | 'appearance'
  | 'modelPool'
  | 'usage'
  | 'agent'
  | 'agentRoute'
  | 'workTypeRoute'
  | 'agentMemory'
  | 'agentResident'
  | 'agentSearch'
  | 'multimodalGeneration'
  | 'agentSchedule'
  | 'projectTeam'
  | 'integrations'
  | 'extensions'
  | 'mcpServers'
  | 'officePreview'
  | 'computerUse'
  | 'privacy'
  | 'advanced'
  | 'about';

export type SettingsMenuItem = {
  key: SettingsMenuKey;
  label: string;
  children?: SettingsMenuItem[];
  showDot?: boolean;
};
